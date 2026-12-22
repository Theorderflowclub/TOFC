import assert from 'node:assert/strict';
import test from 'node:test';
import { MessageFlags } from 'discord.js';
import {
  XML_BUTTON_LABEL,
  XML_COPY,
  handleIntradayXmlDownload,
  xmlButtonCustomId,
} from '../src/handlers/intradayXmlButtons.js';
import { createMemoryXmlStore } from '../src/services/intradayXmlStore.js';

const SESSION = '2026-12-22';
const XML = '<levels session="2026-12-22"/>';

function createInteraction(overrides = {}) {
  const replies = [];
  const interaction = {
    customId: xmlButtonCustomId(SESSION),
    channelId: '1505682147485155478',
    deferred: false,
    replied: false,
    user: {
      id: '111111111111111111',
      username: 'ada',
      globalName: 'Ada Lovelace',
    },
    member: { displayName: 'Ada' },
    message: { id: '123456789012345678' },
    async deferReply(payload) {
      this.deferred = true;
      replies.push({ type: 'defer', payload });
    },
    async editReply(payload) {
      this.replied = true;
      replies.push({ type: 'edit', payload });
    },
    async reply(payload) {
      this.replied = true;
      replies.push({ type: 'reply', payload });
    },
    async followUp(payload) {
      replies.push({ type: 'follow', payload });
    },
    ...overrides,
  };
  return { interaction, replies };
}

test('download button copy never says GEX', () => {
  assert.equal(XML_BUTTON_LABEL, 'Download Intraday Levels XML');
  for (const text of [XML_BUTTON_LABEL, ...Object.values(XML_COPY)]) {
    assert.equal(text.toLowerCase().includes('gex'), false);
    assert.match(text.toLowerCase(), /intraday levels/);
  }
});

test('download button replies ephemerally with the stored XML and logs the click', async () => {
  const store = createMemoryXmlStore();
  await store.upsertSession({
    sessionDate: SESSION,
    filename: 'intraday-levels-2026-12-22.xml',
    xmlContent: XML,
  });
  const { interaction, replies } = createInteraction();
  await handleIntradayXmlDownload(interaction, { xmlStore: store }, [SESSION]);

  assert.equal(replies[0].type, 'defer');
  assert.equal(replies[0].payload.flags, MessageFlags.Ephemeral);
  const edit = replies.find((entry) => entry.type === 'edit');
  assert.equal(edit.payload.content, XML_COPY.success);
  assert.equal(edit.payload.files[0].name, 'intraday-levels-2026-12-22.xml');
  assert.equal(Buffer.from(edit.payload.files[0].attachment).toString('utf8'), XML);
  assert.equal(store.downloadRows.length, 1);
  assert.equal(store.downloadRows[0].discord_user_id, '111111111111111111');
  assert.equal(store.downloadRows[0].discord_username, 'ada');
  assert.equal(store.downloadRows[0].discord_display_name, 'Ada');
  assert.equal(store.downloadRows[0].channel_id, '1505682147485155478');
  assert.equal(store.downloadRows[0].message_id, '123456789012345678');
});

test('download button handles missing XML, bad dates, and store errors without throwing', async () => {
  const store = createMemoryXmlStore();
  const missing = createInteraction();
  await handleIntradayXmlDownload(missing.interaction, { xmlStore: store }, [SESSION]);
  assert.equal(missing.replies.at(-1).payload.content, XML_COPY.missing);
  assert.equal(store.downloadRows.length, 0);

  const invalid = createInteraction();
  await handleIntradayXmlDownload(invalid.interaction, { xmlStore: store }, ['nope']);
  assert.equal(invalid.replies.at(-1).payload.content, XML_COPY.invalid);

  const failing = {
    async getSession() {
      throw new Error('connection lost');
    },
  };
  const dbError = createInteraction();
  await handleIntradayXmlDownload(dbError.interaction, { xmlStore: failing }, [SESSION]);
  assert.equal(dbError.replies.at(-1).payload.content, XML_COPY.unavailable);

  const unavailable = createInteraction();
  await handleIntradayXmlDownload(unavailable.interaction, {}, [SESSION]);
  assert.equal(unavailable.replies.at(-1).payload.content, XML_COPY.unavailable);
});

test('a download log failure still returns the XML file', async () => {
  const store = createMemoryXmlStore();
  await store.upsertSession({
    sessionDate: SESSION,
    filename: 'levels.xml',
    xmlContent: XML,
  });
  store.logDownload = async () => {
    throw new Error('log insert failed');
  };
  const { interaction, replies } = createInteraction();
  await handleIntradayXmlDownload(interaction, { xmlStore: store }, [SESSION]);
  const edit = replies.find((entry) => entry.type === 'edit');
  assert.equal(edit.payload.content, XML_COPY.success);
  assert.equal(edit.payload.files[0].name, 'levels.xml');
});
