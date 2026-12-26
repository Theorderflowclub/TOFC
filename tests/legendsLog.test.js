import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits } from 'discord.js';
import {
  CHAMPION_COLOR,
  CHAMPION_HEADING,
  CHAMPION_PROMOTION,
  DEFAULT_CHAMPION_ROLE_ID,
  DEFAULT_LEGEND_ROLE_ID,
  DEFAULT_LEGENDS_CHANNEL_ID,
  DEFAULT_LEGENDS_GUILD_ID,
  LEGEND_HEADING,
  LEGEND_PROMOTION,
  PRESTIGE_4_HEADING,
  SHOWCASE_TITLE,
  buildPromotionMessage,
  buildShowcaseMessage,
  formatLegendDate,
  handleLegendsMemberLeave,
  handleLegendsMemberUpdate,
  isChampionRoleName,
  isLegendRoleName,
  isPrestigeRankName,
  legendsColor,
  partitionHallOfFame,
  resetLegendsLogState,
  resolveHallRole,
  resolvePrestigeRankRole,
  syncLegendsLog,
} from '../src/services/legendsLogService.js';

const GUILD = DEFAULT_LEGENDS_GUILD_ID;
const CHANNEL = DEFAULT_LEGENDS_CHANNEL_ID;
const LEGEND_ROLE = '200000000000000004';
const CHAMPION_ROLE = '200000000000000005';
const OTHER_ROLE = '200000000000000006';
const BOT = '100000000000000099';
const ADA = '100000000000000001';
const BEA = '100000000000000002';
const GHOST = '1424940622049050637';
const OPTIONS = { guildId: GUILD, channelId: CHANNEL, legendRoleId: null, championRoleId: null };

function role(id, name) {
  return { id, name };
}

function member(id, username, roleIds, { bot = false, guild = null, client = null } = {}) {
  return {
    id,
    guild,
    client,
    nickname: username,
    user: {
      id,
      bot,
      username,
      tag: username,
      displayAvatarURL: () => `https://cdn.example/${id}.png`,
    },
    roles: { cache: new Map(roleIds.map((roleId) => [roleId, { id: roleId }])) },
  };
}

function hallText({ champions = [], legends = [] } = {}) {
  return [
    CHAMPION_HEADING,
    ...champions.map((id) => `💎 <@${id}>`),
    '',
    LEGEND_HEADING,
    ...legends.map((id) => `👑 <@${id}>`),
  ].join('\n');
}

function createHarness({ roles, members = [], history = [], permissions = null }) {
  const sent = [];
  const edits = [];
  const store = new Map();
  const messages = new Map(history.map((message) => [message.id, message]));
  const channel = {
    id: CHANNEL,
    isTextBased: () => true,
    permissionsFor: () => ({
      has: (bit) => (permissions ? permissions.has(bit) : true),
    }),
    messages: {
      fetch: async (arg) => {
        if (typeof arg === 'string') {
          const message = messages.get(arg);
          if (!message) {
            const error = new Error('Unknown Message');
            error.code = 10008;
            throw error;
          }
          return message;
        }
        return messages;
      },
    },
    send: async (payload) => {
      const message = {
        id: `msg-${messages.size + 1}`,
        author: { id: BOT },
        content: payload.content ?? null,
        embeds: (payload.embeds || []).map((embed) => embed.toJSON()),
        edit: async (next) => {
          edits.push(next);
          message.embeds = (next.embeds || []).map((embed) => embed.toJSON());
          return message;
        },
        delete: async () => {
          messages.delete(message.id);
        },
      };
      messages.set(message.id, message);
      sent.push(payload);
      return message;
    },
  };

  const roleMap = new Map(roles.map((entry) => [entry.id, entry]));
  const memberMap = new Map(members.map((entry) => [entry.id, entry]));
  const guild = {
    id: GUILD,
    roles: { cache: roleMap, fetch: async () => roleMap },
    members: { me: { id: BOT }, cache: memberMap, fetch: async (id) => (id ? memberMap.get(id) : memberMap) },
    channels: { cache: new Map([[CHANNEL, channel]]), fetch: async () => channel },
  };
  const client = {
    user: { id: BOT },
    guilds: { cache: new Map([[GUILD, guild]]), fetch: async () => guild },
    db: {
      async get(key, fallback = null) {
        return store.has(key) ? store.get(key) : fallback;
      },
      async set(key, value) {
        store.set(key, structuredClone(value));
        return true;
      },
    },
  };
  for (const entry of members) {
    entry.guild = guild;
    entry.client = client;
  }
  return { client, guild, channel, sent, edits, store, messages };
}

const RANK_ROLES = [role(LEGEND_ROLE, 'LEGEND'), role(CHAMPION_ROLE, 'CHAMPION')];

test('legend and champion names match current ranks and skip nearby names', () => {
  for (const name of ['LEGEND', 'legend', '👑 LEGEND', 'LEGEND (1%)', '1% Legend', 'Legend | 1%']) {
    assert.equal(isLegendRoleName(name), true, name);
    assert.equal(isChampionRoleName(name), false, name);
  }
  for (const name of ['CHAMPION', 'champion', '🏆 Champion', 'CHAMPION (0.1%)', '0.1% Champion']) {
    assert.equal(isChampionRoleName(name), true, name);
    assert.equal(isLegendRoleName(name), false, name);
  }
  for (const name of ['Legendary', 'Championship', 'Premium', 'Prestige 4', 'PRESTIGE FIVE']) {
    assert.equal(isLegendRoleName(name), false, name);
    assert.equal(isChampionRoleName(name), false, name);
  }

  for (const name of ['Prestige 4', 'prestige-4', 'Prestige-4', '🏆 Prestige 4', 'PRESTIGE FOUR', 'prestige four']) {
    assert.equal(isPrestigeRankName(name, 4), true, name);
    assert.equal(isPrestigeRankName(name, 5), false, name);
  }
  for (const name of ['Prestige 5', 'prestige-5', 'Prestige-5', 'Prestige 5 | Champion', 'PRESTIGE FIVE']) {
    assert.equal(isPrestigeRankName(name, 5), true, name);
    assert.equal(isPrestigeRankName(name, 4), false, name);
  }

  const current = [role(LEGEND_ROLE, '👑 LEGEND (1%)'), role(CHAMPION_ROLE, 'CHAMPION (0.1%)')];
  assert.equal(resolveHallRole(current, 'legend', null).role.id, LEGEND_ROLE);
  assert.equal(resolveHallRole(current, 'champion', null).role.id, CHAMPION_ROLE);
  assert.equal(resolveHallRole([role(LEGEND_ROLE, 'LEGEND'), role(OTHER_ROLE, 'legend')], 'legend', null).role, null);
});

test('roles resolve by live id, explicit override, and legacy prestige names', () => {
  const live = [
    role(DEFAULT_LEGEND_ROLE_ID, 'renamed-legend'),
    role(DEFAULT_CHAMPION_ROLE_ID, 'renamed-champion'),
    role(LEGEND_ROLE, 'LEGEND'),
  ];
  assert.equal(resolveHallRole(live, 'legend').role.id, DEFAULT_LEGEND_ROLE_ID);
  assert.equal(resolveHallRole(live, 'champion').role.id, DEFAULT_CHAMPION_ROLE_ID);
  assert.equal(resolveHallRole(live, 'legend', LEGEND_ROLE).role.id, LEGEND_ROLE);
  assert.equal(resolveHallRole(live, 'legend', OTHER_ROLE).reason, 'missing-id');

  const previousLegend = process.env.LEGEND_ROLE_ID;
  const previousChampion = process.env.CHAMPION_ROLE_ID;
  process.env.LEGEND_ROLE_ID = LEGEND_ROLE;
  process.env.CHAMPION_ROLE_ID = CHAMPION_ROLE;
  try {
    const envRoles = [role(LEGEND_ROLE, 'custom-legend'), role(CHAMPION_ROLE, 'custom-champion')];
    assert.equal(resolveHallRole(envRoles, 'legend').role.id, LEGEND_ROLE);
    assert.equal(resolveHallRole(envRoles, 'champion').role.id, CHAMPION_ROLE);
  } finally {
    if (previousLegend === undefined) delete process.env.LEGEND_ROLE_ID;
    else process.env.LEGEND_ROLE_ID = previousLegend;
    if (previousChampion === undefined) delete process.env.CHAMPION_ROLE_ID;
    else process.env.CHAMPION_ROLE_ID = previousChampion;
  }

  const legacy = [
    role('200000000000000001', 'PRESTIGE ONE'),
    role(LEGEND_ROLE, 'PRESTIGE FOUR'),
    role(CHAMPION_ROLE, 'PRESTIGE FIVE'),
    role(OTHER_ROLE, 'PRESTIGE FOURTEEN'),
  ];
  assert.equal(resolvePrestigeRankRole(legacy, 4, null).role.id, LEGEND_ROLE);
  assert.equal(resolvePrestigeRankRole(legacy, 5, null).role.id, CHAMPION_ROLE);

  const mixed = [role(LEGEND_ROLE, 'LEGEND'), role(CHAMPION_ROLE, 'PRESTIGE FIVE')];
  assert.equal(resolveHallRole(mixed, 'legend', null).role.id, LEGEND_ROLE);
  assert.equal(resolveHallRole(mixed, 'champion', null).role, null);
});

test('the hall of fame lists champions above legends and pings one rank at a time', () => {
  const promotedAt = new Date('2026-11-10T15:04:00.000Z');
  assert.equal(formatLegendDate(promotedAt), 'Nov 10, 2026');

  const both = partitionHallOfFame([
    member(ADA, 'ada', [LEGEND_ROLE, CHAMPION_ROLE]),
    member(BEA, 'bea', [LEGEND_ROLE]),
    member(BOT, 'tofc-bot', [LEGEND_ROLE, CHAMPION_ROLE], { bot: true }),
    member(GHOST, 'ghost', [LEGEND_ROLE]),
  ], LEGEND_ROLE, CHAMPION_ROLE);
  assert.deepEqual(both.champions.map((person) => person.id), [ADA]);
  assert.deepEqual(both.legends.map((person) => person.id), [BEA, GHOST]);

  const departed = member(GHOST, 'ghost', [LEGEND_ROLE]);
  departed.left = true;
  const currentOnly = partitionHallOfFame([
    member(ADA, 'ada', [LEGEND_ROLE, CHAMPION_ROLE]),
    member(BEA, 'bea', [LEGEND_ROLE]),
    departed,
  ], LEGEND_ROLE, CHAMPION_ROLE);
  assert.deepEqual(currentOnly.legends.map((person) => person.id), [BEA]);
  assert.equal(currentOnly.legendHolders.includes(GHOST), false);

  const showcase = buildShowcaseMessage({ championIds: [ADA], legendIds: [BEA] });
  const showcaseJson = showcase.embeds[0].toJSON();
  assert.equal(showcaseJson.title, SHOWCASE_TITLE);
  assert.equal(showcaseJson.description, hallText({ champions: [ADA], legends: [BEA] }));
  assert.equal(showcaseJson.color, legendsColor());
  assert.equal(showcaseJson.footer.text, 'Total Legends: 2');
  assert.equal(showcaseJson.description.includes('Prestige-5'), false);
  assert.equal(showcaseJson.description.includes('Prestige-4'), false);
  assert.deepEqual(showcase.allowedMentions, { parse: [] });
  assert.equal(showcase.content, undefined);

  const legend = buildPromotionMessage({
    rank: 'legend',
    userId: BEA,
    avatarUrl: 'https://cdn.example/bea.png',
    promotedAt,
  });
  assert.equal(legend.content, `🔥 <@${BEA}> ${LEGEND_PROMOTION}`);
  assert.match(legend.content, /Legend \(1%\)/);
  assert.equal(legend.content.includes('Prestige-4'), false);
  assert.deepEqual(legend.allowedMentions, { parse: [], users: [BEA] });
  assert.equal(legend.embeds[0].toJSON().color, legendsColor());
  assert.equal(legend.embeds[0].toJSON().description, 'Promoted Nov 10, 2026');
  assert.equal(legend.embeds[0].toJSON().thumbnail.url, 'https://cdn.example/bea.png');

  const champion = buildPromotionMessage({
    rank: 'champion',
    userId: ADA,
    avatarUrl: 'https://cdn.example/ada.png',
    promotedAt,
  });
  assert.equal(champion.content, `🏆 <@${ADA}> ${CHAMPION_PROMOTION}`);
  assert.match(champion.content, /Champion \(0\.1%\)/);
  assert.equal(champion.content.includes('Prestige-5'), false);
  assert.deepEqual(champion.allowedMentions, { parse: [], users: [ADA] });
  const championEmbed = champion.embeds[0].toJSON();
  assert.equal(championEmbed.color, CHAMPION_COLOR);
  assert.equal(championEmbed.title, '👑 Champion (0.1%)');
  assert.equal(championEmbed.description, 'Crowned Nov 10, 2026');
  assert.equal(championEmbed.thumbnail.url, 'https://cdn.example/ada.png');
});

describe('legends log', { concurrency: false }, () => {
  test('backfill posts one showcase and a restart does not post again', async () => {
    resetLegendsLogState();
    const harness = createHarness({
      roles: RANK_ROLES,
      members: [
        member(ADA, 'ada', [LEGEND_ROLE, CHAMPION_ROLE]),
        member(BEA, 'bea', [LEGEND_ROLE]),
        member(BOT, 'tofc-bot', [LEGEND_ROLE], { bot: true }),
      ],
    });

    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.sent[0].content, undefined);
    assert.deepEqual(harness.sent[0].allowedMentions, { parse: [] });
    const description = harness.sent[0].embeds[0].toJSON().description;
    assert.equal(description, hallText({ champions: [ADA], legends: [BEA] }));
    assert.equal(description.includes(BOT), false);
    assert.equal(description.includes(`👑 <@${ADA}>`), false);

    resetLegendsLogState();
    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.edits.length, 0);

    const cal = member('100000000000000003', 'cal', [LEGEND_ROLE], {
      guild: harness.guild,
      client: harness.client,
    });
    harness.guild.members.cache.set(cal.id, cal);
    resetLegendsLogState();
    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.filter((payload) => payload.content).length, 0);
    assert.equal(harness.edits.at(-1).embeds[0].toJSON().description, hallText({ champions: [ADA], legends: [BEA, cal.id] }));
    assert.deepEqual(harness.edits.at(-1).allowedMentions, { parse: [] });
  });

  test('startup deletes extra bot hall of fame copies and does not ping', async () => {
    resetLegendsLogState();
    const deleted = [];
    const harness = createHarness({
      roles: RANK_ROLES,
      members: [member(BEA, 'bea', [LEGEND_ROLE])],
    });
    const promo = {
      id: '1569664297997430001',
      author: { id: BOT },
      content: `🔥 <@${BEA}> ${LEGEND_PROMOTION}`,
      embeds: [{ description: 'Promoted Nov 10, 2026' }],
      delete: async () => {
        throw new Error('promotion deleted');
      },
    };
    const human = {
      id: '1569664297997430002',
      author: { id: BEA },
      embeds: [{ title: SHOWCASE_TITLE, description: 'member copy', footer: { text: 'Total Legends: 9' } }],
      delete: async () => {
        throw new Error('member message deleted');
      },
    };
    const older = {
      id: '1569664297997430010',
      author: { id: BOT },
      embeds: [{ title: SHOWCASE_TITLE, description: 'older copy', footer: { text: 'Total Legends: 1' } }],
      edit: async (next) => {
        older.embeds = next.embeds.map((embed) => embed.toJSON());
        return older;
      },
      delete: async () => {
        deleted.push(older.id);
        harness.messages.delete(older.id);
      },
    };
    const newer = {
      id: '1569664297997430099',
      author: { id: BOT },
      embeds: [{ title: '🏆 TOFC LEGENDS: Hall of Fame', description: PRESTIGE_4_HEADING, footer: { text: 'Total Legends: 1' } }],
      edit: async () => {
        throw new Error('newer copy edited');
      },
      delete: async () => {
        deleted.push(newer.id);
        harness.messages.delete(newer.id);
      },
    };
    for (const message of [promo, human, older, newer]) harness.messages.set(message.id, message);

    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 0);
    assert.deepEqual(deleted, [newer.id]);
    assert.equal(harness.messages.has(older.id), true);
    assert.equal(harness.messages.has(promo.id), true);
    assert.equal(harness.messages.has(human.id), true);
    assert.equal(older.embeds[0].description, hallText({ legends: [BEA] }));
    assert.equal(harness.messages.has(newer.id), false);
  });

  test('an existing bot showcase is edited in place and drops departed members', async () => {
    resetLegendsLogState();
    const edits = [];
    const existing = {
      id: 'existing-showcase',
      author: { id: BOT },
      embeds: [{
        title: SHOWCASE_TITLE,
        description: `${PRESTIGE_4_HEADING}\n👑 <@${GHOST}>`,
        footer: { text: 'Total Legends: 1' },
      }],
      edit: async (next) => {
        edits.push(next);
        existing.embeds = next.embeds.map((embed) => embed.toJSON());
        return existing;
      },
    };
    const human = {
      id: 'human-showcase',
      author: { id: ADA },
      embeds: [{ title: SHOWCASE_TITLE, description: 'nope' }],
      edit: async () => {
        throw new Error('member message was edited');
      },
    };
    const harness = createHarness({
      roles: [role(LEGEND_ROLE, 'legend'), role(CHAMPION_ROLE, 'champion')],
      members: [member(ADA, 'ada', [LEGEND_ROLE])],
      history: [human, existing],
    });

    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 0);
    assert.equal(edits.length, 1);
    assert.deepEqual(edits[0].allowedMentions, { parse: [] });
    assert.equal(edits[0].embeds[0].toJSON().description, hallText({ legends: [ADA] }));
    assert.equal(edits[0].embeds[0].toJSON().description.includes(GHOST), false);
    assert.equal(edits[0].embeds[0].toJSON().footer.text, 'Total Legends: 1');
  });

  test('gaining legend pings once, and gaining champion pings the champion message', async () => {
    resetLegendsLogState();
    const ada = member(ADA, 'ada', []);
    const harness = createHarness({ roles: RANK_ROLES, members: [ada] });
    ada.guild = harness.guild;
    ada.client = harness.client;

    await handleLegendsMemberUpdate({ nickname: 'ada' }, ada, OPTIONS);
    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.sent[0].content, undefined);

    ada.roles.cache.set(LEGEND_ROLE, { id: LEGEND_ROLE });
    await handleLegendsMemberUpdate(null, ada, OPTIONS);
    await handleLegendsMemberUpdate(null, ada, OPTIONS);
    const legendPings = harness.sent.filter((payload) => payload.content?.startsWith('🔥'));
    assert.equal(legendPings.length, 1);
    assert.equal(legendPings[0].content, `🔥 <@${ADA}> ${LEGEND_PROMOTION}`);
    assert.equal(harness.edits.at(-1).embeds[0].toJSON().description, hallText({ legends: [ADA] }));

    ada.roles.cache.set(CHAMPION_ROLE, { id: CHAMPION_ROLE });
    await handleLegendsMemberUpdate(null, ada, OPTIONS);
    await handleLegendsMemberUpdate(null, ada, OPTIONS);
    const championPings = harness.sent.filter((payload) => payload.content?.startsWith('🏆'));
    assert.equal(championPings.length, 1);
    assert.equal(championPings[0].content, `🏆 <@${ADA}> ${CHAMPION_PROMOTION}`);
    assert.equal(championPings[0].embeds[0].toJSON().color, CHAMPION_COLOR);
    const listed = harness.edits.at(-1).embeds[0].toJSON().description;
    assert.equal(listed, hallText({ champions: [ADA] }));
    assert.equal(listed.includes(`👑 <@${ADA}>`), false);
  });

  test('a failed promotion can be retried, and losing legend only updates the list', async () => {
    resetLegendsLogState();
    const ada = member(ADA, 'ada', [LEGEND_ROLE]);
    const harness = createHarness({ roles: RANK_ROLES, members: [ada] });
    ada.guild = harness.guild;
    ada.client = harness.client;
    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 1);

    const bea = member(BEA, 'bea', [LEGEND_ROLE], { guild: harness.guild, client: harness.client });
    harness.guild.members.cache.set(BEA, bea);
    let fail = true;
    const send = harness.channel.send;
    harness.channel.send = async (payload) => {
      if (fail && payload.content) {
        fail = false;
        throw new Error('discord down');
      }
      return send(payload);
    };

    await handleLegendsMemberUpdate(null, bea, OPTIONS);
    assert.equal(harness.sent.filter((payload) => payload.content).length, 0);
    await handleLegendsMemberUpdate(null, bea, OPTIONS);
    assert.equal(harness.sent.filter((payload) => payload.content).length, 1);

    ada.roles.cache.clear();
    const sentBefore = harness.sent.length;
    await handleLegendsMemberUpdate(null, ada, OPTIONS);
    assert.equal(harness.sent.length, sentBefore);
    assert.equal(harness.edits.at(-1).embeds[0].toJSON().description, hallText({ legends: [BEA] }));
  });

  test('missing embed permission does not mark the backfill done', async () => {
    resetLegendsLogState();
    const harness = createHarness({
      roles: RANK_ROLES,
      members: [member(ADA, 'ada', [LEGEND_ROLE])],
      permissions: new Set([PermissionFlagsBits.ViewChannel]),
    });
    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 0);

    harness.channel.permissionsFor = () => ({ has: () => true });
    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 1);
  });

  test('two legend roles stay unlisted until an id is chosen', async () => {
    resetLegendsLogState();
    const harness = createHarness({
      roles: [role(LEGEND_ROLE, 'LEGEND'), role(OTHER_ROLE, 'legend'), role(CHAMPION_ROLE, 'CHAMPION')],
      members: [member(ADA, 'ada', [LEGEND_ROLE])],
    });
    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.sent[0].embeds[0].toJSON().description.includes(ADA), false);

    await syncLegendsLog(harness.client, { ...OPTIONS, legendRoleId: LEGEND_ROLE });
    assert.equal(harness.edits.at(-1).embeds[0].toJSON().description, hallText({ legends: [ADA] }));
  });

  test('a role gain before ready still posts the promotion and edits the showcase', async () => {
    resetLegendsLogState();
    const ada = member(ADA, 'ada', [LEGEND_ROLE]);
    const before = member(ADA, 'ada', []);
    const harness = createHarness({ roles: RANK_ROLES, members: [ada] });
    ada.guild = harness.guild;
    ada.client = harness.client;
    before.guild = harness.guild;

    await handleLegendsMemberUpdate(before, ada, OPTIONS);
    await handleLegendsMemberUpdate(before, ada, OPTIONS);

    const promotions = harness.sent.filter((payload) => payload.content);
    assert.equal(promotions.length, 1);
    assert.equal(promotions[0].content, `🔥 <@${ADA}> ${LEGEND_PROMOTION}`);
    const descriptions = [
      ...harness.sent.map((payload) => payload.embeds?.[0]?.toJSON?.().description),
      ...harness.edits.map((payload) => payload.embeds?.[0]?.toJSON?.().description),
    ].filter(Boolean);
    assert.equal(descriptions.some((description) => description === hallText({ legends: [ADA] })), true);
  });

  test('gaining both ranks in one event posts both messages and lists the champion once', async () => {
    resetLegendsLogState();
    const ada = member(ADA, 'ada', []);
    const harness = createHarness({ roles: RANK_ROLES, members: [ada] });
    ada.guild = harness.guild;
    ada.client = harness.client;
    await syncLegendsLog(harness.client, OPTIONS);

    ada.roles.cache.set(LEGEND_ROLE, { id: LEGEND_ROLE });
    ada.roles.cache.set(CHAMPION_ROLE, { id: CHAMPION_ROLE });
    const before = member(ADA, 'ada', [], { guild: harness.guild, client: harness.client });
    await handleLegendsMemberUpdate(before, ada, OPTIONS);

    const promotions = harness.sent.filter((payload) => payload.content);
    assert.deepEqual(promotions.map((payload) => payload.content), [
      `🔥 <@${ADA}> ${LEGEND_PROMOTION}`,
      `🏆 <@${ADA}> ${CHAMPION_PROMOTION}`,
    ]);
    assert.equal(harness.edits.at(-1).embeds[0].toJSON().description, hallText({ champions: [ADA] }));
  });

  test('removing champion edits the showcase and does not post', async () => {
    resetLegendsLogState();
    const ada = member(ADA, 'ada', [LEGEND_ROLE, CHAMPION_ROLE]);
    const harness = createHarness({ roles: RANK_ROLES, members: [ada] });
    ada.guild = harness.guild;
    ada.client = harness.client;
    await syncLegendsLog(harness.client, OPTIONS);

    const before = member(ADA, 'ada', [LEGEND_ROLE, CHAMPION_ROLE], { guild: harness.guild, client: harness.client });
    ada.roles.cache.delete(CHAMPION_ROLE);
    const sentBefore = harness.sent.length;
    await handleLegendsMemberUpdate(before, ada, OPTIONS);

    assert.equal(harness.sent.length, sentBefore);
    assert.equal(harness.edits.at(-1).embeds[0].toJSON().description, hallText({ legends: [ADA] }));
    assert.equal(harness.edits.at(-1).allowedMentions.parse.length, 0);
  });

  test('an ambiguous champion role still lists legends', async () => {
    resetLegendsLogState();
    const harness = createHarness({
      roles: [role(LEGEND_ROLE, 'LEGEND'), role(CHAMPION_ROLE, 'CHAMPION'), role(OTHER_ROLE, 'champion')],
      members: [member(BEA, 'bea', [LEGEND_ROLE])],
    });
    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.sent[0].embeds[0].toJSON().description, hallText({ legends: [BEA] }));
    assert.equal(harness.sent[0].embeds[0].toJSON().footer.text, 'Total Legends: 1');
  });

  test('a missing legend role still lists champions', async () => {
    resetLegendsLogState();
    const harness = createHarness({
      roles: [role(CHAMPION_ROLE, 'CHAMPION')],
      members: [member(ADA, 'ada', [CHAMPION_ROLE]), member(BEA, 'bea', [])],
    });
    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.sent[0].embeds[0].toJSON().description, hallText({ champions: [ADA] }));
    assert.equal(harness.sent[0].embeds[0].toJSON().footer.text, 'Total Legends: 1');
  });

  test('a missing champion role still lists legends', async () => {
    resetLegendsLogState();
    const harness = createHarness({
      roles: [role(LEGEND_ROLE, 'LEGEND')],
      members: [member(BEA, 'bea', [LEGEND_ROLE])],
    });
    await syncLegendsLog(harness.client, OPTIONS);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.sent[0].embeds[0].toJSON().description, hallText({ legends: [BEA] }));
  });

  test('live default role ids update the showcase without name matching', async () => {
    resetLegendsLogState();
    const harness = createHarness({
      roles: [role(DEFAULT_LEGEND_ROLE_ID, 'top-one-percent'), role(DEFAULT_CHAMPION_ROLE_ID, 'top-tenth')],
      members: [
        member(ADA, 'ada', [DEFAULT_LEGEND_ROLE_ID, DEFAULT_CHAMPION_ROLE_ID]),
        member(BEA, 'bea', [DEFAULT_LEGEND_ROLE_ID]),
      ],
    });
    await syncLegendsLog(harness.client, { guildId: GUILD, channelId: CHANNEL });
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.sent[0].embeds[0].toJSON().description, hallText({ champions: [ADA], legends: [BEA] }));
  });

  test('leaving the server removes the member from the showcase without pinging', async () => {
    resetLegendsLogState();
    const ada = member(ADA, 'ada', [LEGEND_ROLE]);
    const bea = member(BEA, 'bea', [LEGEND_ROLE]);
    const harness = createHarness({ roles: RANK_ROLES, members: [ada, bea] });
    ada.guild = harness.guild;
    ada.client = harness.client;
    bea.guild = harness.guild;
    bea.client = harness.client;
    await syncLegendsLog(harness.client, OPTIONS);

    harness.guild.members.cache.delete(ADA);
    const sentBefore = harness.sent.length;
    await handleLegendsMemberLeave(ada, OPTIONS);
    assert.equal(harness.sent.length, sentBefore);
    assert.equal(harness.edits.at(-1).embeds[0].toJSON().description, hallText({ legends: [BEA] }));
    assert.equal(harness.edits.at(-1).embeds[0].toJSON().description.includes(ADA), false);
  });
});
