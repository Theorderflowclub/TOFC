import assert from 'node:assert/strict';
import express from 'express';
import { PermissionFlagsBits } from 'discord.js';
import test from 'node:test';
import { TOFC_GUILD_ID } from '../src/http/publish.js';
import { createPublishXmlHandler, createXmlDownloadsHandler, XML_LIMITS } from '../src/http/publishXml.js';
import { createWebApp } from '../src/http/createWebApp.js';
import { createMemoryXmlStore } from '../src/services/intradayXmlStore.js';
import { XML_BUTTON_LABEL, xmlButtonCustomId } from '../src/handlers/intradayXmlButtons.js';

const SECRET = 'test-secret-value';
const LEVELS = '1505682147485155478';
const ALERTS = '1564051322485870803';
const MESSAGE_ID = '123456789012345678';
const SESSION = '2026-12-22';
const XML = '<levels session="2026-12-22"><level name="open"/></levels>';

function enabledConfig(channels = [LEVELS], secret = SECRET) {
  return {
    enabled: true,
    secret,
    secretHasWhitespace: /\s/.test(secret),
    allowedChannels: new Set(channels),
    invalidChannelIds: [],
  };
}

function createFixture(clientOptions = {}, handlerOptions = {}) {
  const calls = { send: [] };
  const denied = clientOptions.deny || new Set();
  const store = handlerOptions.store || createMemoryXmlStore();
  const channel = {
    id: clientOptions.channelId || LEVELS,
    guildId: TOFC_GUILD_ID,
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor() {
      return { has: (bit) => !denied.has(bit) };
    },
    guild: {
      id: TOFC_GUILD_ID,
      members: { me: { id: 'bot' } },
    },
    async send(payload) {
      calls.send.push(payload);
      if (clientOptions.sendError) throw clientOptions.sendError;
      return { id: MESSAGE_ID };
    },
  };
  const guild = {
    id: TOFC_GUILD_ID,
    channels: {
      async fetch(id) {
        return { ...channel, id };
      },
    },
  };
  const client = {
    isReady: () => true,
    commands: { size: 1 },
    db: { getStatus: () => ({ isDegraded: false, connectionType: 'postgres' }) },
    guilds: {
      cache: { size: 1, get: (id) => (id === TOFC_GUILD_ID ? guild : undefined) },
      async fetch() { return guild; },
    },
    xmlStore: store,
  };
  const lines = [];
  const shared = {
    getClient: () => client,
    readConfig: () => handlerOptions.config || enabledConfig(),
    logger: { warn: (message) => lines.push(String(message)) },
    getStore: () => store,
    limits: handlerOptions.limits,
  };
  return {
    client,
    calls,
    lines,
    store,
    publish: createPublishXmlHandler(shared),
    stats: createXmlDownloadsHandler(shared),
  };
}

function xmlApp(fixture) {
  const app = express();
  app.post('/internal/publish-xml', fixture.publish);
  app.get('/internal/xml-downloads', fixture.stats);
  return app;
}

async function withServer(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function readBody(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function postJson(base, body, { token = SECRET } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${base}/internal/publish-xml`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { response, json: await readBody(response) };
}

function validPayload(overrides = {}) {
  return {
    channelId: LEVELS,
    sessionDate: SESSION,
    content: 'The intraday levels for today are ready.',
    mentionEveryone: false,
    xmlFilename: 'intraday-levels-2026-12-22.xml',
    xmlContent: XML,
    ...overrides,
  };
}

test('XML publish stores the file, posts a download button, and never says GEX', async () => {
  const fixture = createFixture();
  await withServer(xmlApp(fixture), async (base) => {
    const { response, json } = await postJson(base, validPayload({
      summaryFilename: 'intraday-levels-2026-12-22.txt',
      summaryContent: 'Session summary',
    }));
    assert.equal(response.status, 201, JSON.stringify(json));
    assert.deepEqual(json, {
      ok: true,
      messageId: MESSAGE_ID,
      sessionDate: SESSION,
      channelId: LEVELS,
      url: `https://discord.com/channels/${TOFC_GUILD_ID}/${LEVELS}/${MESSAGE_ID}`,
    });
  });

  assert.equal(fixture.calls.send.length, 1);
  const payload = fixture.calls.send[0];
  assert.equal(payload.content, 'The intraday levels for today are ready.');
  assert.equal(payload.components[0].components[0].data.label, XML_BUTTON_LABEL);
  assert.equal(payload.components[0].components[0].data.custom_id, xmlButtonCustomId(SESSION));
  assert.equal(payload.files[0].name, 'intraday-levels-2026-12-22.txt');
  assert.equal(JSON.stringify(payload).includes('GEX'), false);
  assert.equal(XML_BUTTON_LABEL.includes('GEX'), false);

  const stored = await fixture.store.getSession(SESSION);
  assert.equal(stored.xml_content, XML);
  assert.equal(stored.message_id, MESSAGE_ID);
  assert.equal(fixture.lines.join('\n').includes(SECRET), false);
  assert.equal(fixture.lines.join('\n').includes(XML), false);
});

test('XML publish validation rejects bad auth, channels, dates, and payloads', async () => {
  const fixture = createFixture();
  await withServer(xmlApp(fixture), async (base) => {
    const unauthorized = await postJson(base, validPayload(), { token: 'wrong' });
    assert.equal(unauthorized.response.status, 401);
    assert.equal(unauthorized.json.error, 'unauthorized');

    const channel = await postJson(base, validPayload({ channelId: ALERTS }));
    assert.equal(channel.response.status, 403);
    assert.equal(channel.json.error, 'channel_not_allowed');

    const date = await postJson(base, validPayload({ sessionDate: '2026-13-40' }));
    assert.equal(date.response.status, 400);
    assert.equal(date.json.error, 'invalid_session_date');

    const missingXml = await postJson(base, validPayload({ xmlContent: '' }));
    assert.equal(missingXml.response.status, 400);
    assert.equal(missingXml.json.error, 'invalid_xml');

    const badName = await postJson(base, validPayload({ xmlFilename: '../secret.xml' }));
    assert.equal(badName.response.status, 400);
    assert.equal(badName.json.error, 'invalid_filename');

    const snowflakeNumber = await postJson(base, validPayload({ channelId: Number(LEVELS) }));
    assert.equal(snowflakeNumber.response.status, 400);
    assert.equal(snowflakeNumber.json.error, 'invalid_channel');
  });
  assert.equal(fixture.calls.send.length, 0);
});

test('XML publish accepts a multipart XML upload', async () => {
  const fixture = createFixture();
  await withServer(xmlApp(fixture), async (base) => {
    const form = new FormData();
    form.set('channelId', LEVELS);
    form.set('sessionDate', SESSION);
    form.set('content', 'Multipart intraday levels');
    form.set('mentionEveryone', 'true');
    form.set('xml', new Blob([XML], { type: 'application/xml' }), 'levels.xml');
    const response = await fetch(`${base}/internal/publish-xml`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}` },
      body: form,
    });
    const json = await readBody(response);
    assert.equal(response.status, 201, JSON.stringify(json));
    assert.equal(json.sessionDate, SESSION);
  });
  assert.equal(fixture.calls.send[0].files, undefined);
  assert.deepEqual(fixture.calls.send[0].allowedMentions, { parse: ['everyone'] });
  const stored = await fixture.store.getSession(SESSION);
  assert.equal(stored.filename, 'levels.xml');
  assert.equal(stored.xml_content, XML);
});

test('XML publish requires Attach Files and stays backwards compatible with the web app routes', async () => {
  const denied = createFixture({ deny: new Set([PermissionFlagsBits.AttachFiles]) });
  await withServer(xmlApp(denied), async (base) => {
    const { response, json } = await postJson(base, validPayload());
    assert.equal(response.status, 403);
    assert.equal(json.error, 'missing_permissions');
  });

  const fixture = createFixture();
  const app = createWebApp(fixture.client, {
    publish: {
      readConfig: () => enabledConfig([LEVELS, ALERTS]),
      logger: { warn() {} },
      getStore: () => fixture.store,
    },
    xml: {
      readConfig: () => enabledConfig([LEVELS]),
      logger: { warn() {} },
      getStore: () => fixture.store,
    },
  });
  await withServer(app, async (base) => {
    const published = await postJson(base, validPayload());
    assert.equal(published.response.status, 201, JSON.stringify(published.json));
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
  });
});

test('download stats aggregate unique members and reject missing days', async () => {
  const fixture = createFixture();
  await fixture.store.upsertSession({
    sessionDate: SESSION,
    filename: 'intraday-levels-2026-12-22.xml',
    xmlContent: XML,
    channelId: LEVELS,
    messageId: MESSAGE_ID,
  });
  await fixture.store.logDownload({
    sessionDate: SESSION,
    discordUserId: '111111111111111111',
    discordUsername: 'ada',
  });
  await fixture.store.logDownload({
    sessionDate: SESSION,
    discordUserId: '111111111111111111',
    discordUsername: 'ada',
  });
  await fixture.store.logDownload({
    sessionDate: SESSION,
    discordUserId: '222222222222222222',
    discordUsername: 'bea',
  });

  await withServer(xmlApp(fixture), async (base) => {
    const unauthorized = await fetch(`${base}/internal/xml-downloads?date=${SESSION}`);
    assert.equal(unauthorized.status, 401);

    const day = await fetch(`${base}/internal/xml-downloads?date=${SESSION}`, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const dayJson = await readBody(day);
    assert.equal(day.status, 200, JSON.stringify(dayJson));
    assert.equal(dayJson.ok, true);
    assert.equal(dayJson.sessionDate, SESSION);
    assert.equal(dayJson.totalDownloads, 3);
    assert.equal(dayJson.uniqueMembers, 2);
    assert.equal(dayJson.members.length, 2);
    assert.equal(dayJson.members.find((member) => member.discordUsername === 'ada').downloadCount, 2);

    const recent = await fetch(`${base}/internal/xml-downloads`, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const recentJson = await readBody(recent);
    assert.equal(recent.status, 200);
    assert.equal(recentJson.days[0].sessionDate, SESSION);
    assert.equal(recentJson.days[0].filename, 'intraday-levels-2026-12-22.xml');
    assert.equal(recentJson.days[0].uniqueMembers, 2);
    assert.equal(recentJson.days[0].totalDownloads, 3);

    const missing = await fetch(`${base}/internal/xml-downloads?date=2026-01-01`, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    assert.equal(missing.status, 404);
    assert.equal((await readBody(missing)).error, 'xml_not_found');

    const invalid = await fetch(`${base}/internal/xml-downloads?date=22-12-2026`, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    assert.equal(invalid.status, 400);
  });
});

test('XML JSON bodies can be larger than the image publish JSON cap', () => {
  assert.equal(XML_LIMITS.maxJsonBytes > 128 * 1024, true);
});
