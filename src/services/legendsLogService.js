import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { getColor } from '../config/bot.js';
import { logger } from '../utils/logger.js';

// Hall of Fame ranks are Discord roles. LEGEND (1%) and CHAMPION (0.1%)
// replaced the old Prestige 4 / Prestige 5 names. Premium (PREMIUM_ROLE_ID)
// is a separate Whop role and is not part of this log.
export const DEFAULT_LEGENDS_GUILD_ID = '1126304434901749761';
export const DEFAULT_LEGENDS_CHANNEL_ID = '1569664297997434930';
export const DEFAULT_LEGEND_ROLE_ID = '1129209962451705876';
export const DEFAULT_CHAMPION_ROLE_ID = '1548395400820695150';
export const SHOWCASE_TITLE = '🏆 TOFC LEGENDS: Hall of Fame';
export const CHAMPION_HEADING = '🥇 Champion (0.1%)';
export const LEGEND_HEADING = '👑 Legend (1%)';
export const LEGEND_PROMOTION = 'got promoted to **Legend (1%)** and is now a **Legend** in the TOFC community!';
export const CHAMPION_PROMOTION = 'won the monthly tournament and reached **Champion (0.1%)**, the highest honor in the TOFC community!';
// Kept so an existing showcase that still uses the old headings is edited in place.
export const PRESTIGE_5_HEADING = '🥇 Prestige-5 · Monthly Tournament Champion(s)';
export const PRESTIGE_4_HEADING = '👑 Prestige-4 Legends';
// Shop legendary gold. The Hall of Fame list itself stays the bot's green.
export const CHAMPION_COLOR = 0xF1C40F;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const EMBED_DESCRIPTION_MAX = 4096;
const RANK_CONFIG = {
  legend: {
    label: 'Legend (1%)',
    optionKeys: ['legendRoleId', 'prestige4RoleId'],
    envKeys: ['LEGEND_ROLE_ID', 'PRESTIGE_4_ROLE_ID'],
    defaultId: DEFAULT_LEGEND_ROLE_ID,
    prestigeRank: 4,
    nameMatch: (name) => isLegendRoleName(name),
  },
  champion: {
    label: 'Champion (0.1%)',
    optionKeys: ['championRoleId', 'prestige5RoleId'],
    envKeys: ['CHAMPION_ROLE_ID', 'PRESTIGE_5_ROLE_ID'],
    defaultId: DEFAULT_CHAMPION_ROLE_ID,
    prestigeRank: 5,
    nameMatch: (name) => isChampionRoleName(name),
  },
};
const REQUIRED_PERMISSIONS = [
  ['ViewChannel', PermissionFlagsBits.ViewChannel],
  ['SendMessages', PermissionFlagsBits.SendMessages],
  ['EmbedLinks', PermissionFlagsBits.EmbedLinks],
  ['ReadMessageHistory', PermissionFlagsBits.ReadMessageHistory],
];

const memory = new Map();
const chains = new Map();
const roleMissUntil = new Map();

export function legendsGuildId() {
  return (process.env.LEGENDS_GUILD_ID || '').trim() || DEFAULT_LEGENDS_GUILD_ID;
}

export function legendsChannelId() {
  return (process.env.LEGENDS_CHANNEL_ID || '').trim() || DEFAULT_LEGENDS_CHANNEL_ID;
}

export function legendsColor() {
  return getColor('green');
}

export function formatLegendDate(date) {
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

export function resetLegendsLogState() {
  memory.clear();
  chains.clear();
  roleMissUntil.clear();
}

function storageKey(guildId) {
  return `legends:${guildId}`;
}

function enqueue(guildId, task) {
  const previous = chains.get(guildId) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  chains.set(guildId, run);
  return run;
}

const RANK_WORDS = [
  ['one', '1'],
  ['two', '2'],
  ['three', '3'],
  ['four', '4'],
  ['five', '5'],
  ['six', '6'],
  ['seven', '7'],
  ['eight', '8'],
  ['nine', '9'],
];

function roleNameKey(name) {
  let text = String(name ?? '').toLowerCase();
  for (const [word, digit] of RANK_WORDS) {
    text = text.replace(new RegExp(`\\b${word}\\b`, 'g'), digit);
  }
  return text.replace(/[^a-z0-9]+/g, '');
}

function roleWords(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[%]/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// "Prestige 4", "prestige-4", and "PRESTIGE FOUR" match.
// "Prestige 40" and "PRESTIGE FOURTEEN" do not.
export function isPrestigeRankName(name, rank) {
  return new RegExp(`^prestige${rank}(?!\\d)`).test(roleNameKey(name));
}

export function isLegendRoleName(name) {
  return roleWords(name).includes('legend');
}

export function isChampionRoleName(name) {
  return roleWords(name).includes('champion');
}

function iter(collection) {
  if (!collection) return [];
  if (typeof collection.values === 'function') return [...collection.values()];
  if (Array.isArray(collection)) return collection;
  return [];
}

function firstDefined(source, keys) {
  if (!source) return undefined;
  for (const key of keys) {
    if (source[key] !== undefined) return source[key];
  }
  return undefined;
}

function configuredRoleId(roleId, envKeys) {
  if (roleId === null) return null;
  if (roleId !== undefined) {
    const trimmed = typeof roleId === 'string' ? roleId.trim() : '';
    return trimmed || null;
  }
  for (const envKey of envKeys) {
    const value = process.env[envKey];
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed) return trimmed;
  }
  return undefined;
}

function uniqueMatch(matches, rank, reason) {
  if (matches.length === 1) return { role: matches[0], reason, matches, rank };
  if (matches.length === 0) return { role: null, reason: 'not-found', matches, rank };
  return { role: null, reason: 'ambiguous', matches, rank };
}

export function resolveHallRole(roles, rank, roleId) {
  const config = RANK_CONFIG[rank];
  const list = iter(roles).filter((role) => role?.id);
  const configured = configuredRoleId(roleId, config.envKeys);
  if (configured) {
    const role = list.find((entry) => entry.id === configured) || null;
    return { role, reason: role ? 'id' : 'missing-id', matches: role ? [role] : [], rank };
  }

  if (roleId !== null) {
    const fallback = list.find((entry) => entry.id === config.defaultId) || null;
    if (fallback) return { role: fallback, reason: 'default-id', matches: [fallback], rank };
  }

  const named = uniqueMatch(list.filter((role) => config.nameMatch(role.name)), rank, 'name');
  if (named.role || named.reason === 'ambiguous') return named;

  const hasCurrentName = list.some((role) => isLegendRoleName(role.name) || isChampionRoleName(role.name));
  if (hasCurrentName) return named;

  return uniqueMatch(
    list.filter((role) => isPrestigeRankName(role.name, config.prestigeRank)),
    rank,
    'legacy-name',
  );
}

export function resolvePrestigeRankRole(roles, rank, roleId) {
  return resolveHallRole(roles, rank === 5 ? 'champion' : 'legend', roleId);
}

function memberIsPresent(member) {
  if (!member?.user || member.user.bot) return false;
  if (member.left === true || member.deleted === true) return false;
  return true;
}

function rememberMember(byId, member, legendRoleId, championRoleId) {
  if (!memberIsPresent(member)) return;
  const id = member.user.id || member.id;
  if (!/^\d{17,20}$/.test(id)) return;
  byId.set(id, {
    id,
    username: member.user.username || id,
    legend: Boolean(legendRoleId && member.roles?.cache?.has?.(legendRoleId)),
    champion: Boolean(championRoleId && member.roles?.cache?.has?.(championRoleId)),
  });
}

export function partitionHallOfFame(members, legendRoleId, championRoleId, changedMember = null) {
  const byId = new Map();
  for (const member of iter(members)) rememberMember(byId, member, legendRoleId, championRoleId);
  if (changedMember) rememberMember(byId, changedMember, legendRoleId, championRoleId);

  const sort = (a, b) => a.username.localeCompare(b.username, 'en') || a.id.localeCompare(b.id);
  const people = [...byId.values()];
  return {
    champions: people.filter((person) => person.champion).sort(sort),
    legends: people.filter((person) => person.legend && !person.champion).sort(sort),
    legendHolders: people.filter((person) => person.legend).map((person) => person.id),
    championHolders: people.filter((person) => person.champion).map((person) => person.id),
    prestige4Holders: people.filter((person) => person.legend).map((person) => person.id),
    prestige5Holders: people.filter((person) => person.champion).map((person) => person.id),
  };
}

function packLines(lines, max = EMBED_DESCRIPTION_MAX) {
  const chunks = [];
  let current = '';
  for (const line of lines) {
    const next = current ? `${current}\n${line}` : line;
    if (current && next.length > max) {
      chunks.push(current);
      current = line;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [''];
}

export function buildShowcaseMessage({ championIds = [], legendIds = [] } = {}, color = legendsColor()) {
  const lines = [
    CHAMPION_HEADING,
    ...championIds.map((id) => `💎 <@${id}>`),
    '',
    LEGEND_HEADING,
    ...legendIds.map((id) => `👑 <@${id}>`),
  ];
  const chunks = packLines(lines).slice(0, 10);
  const total = championIds.length + legendIds.length;
  const embeds = chunks.map((description, index) => {
    const embed = new EmbedBuilder().setColor(color).setDescription(description);
    if (index === 0) embed.setTitle(SHOWCASE_TITLE);
    if (index === chunks.length - 1) embed.setFooter({ text: `Total Legends: ${total}` });
    return embed;
  });
  return {
    embeds,
    allowedMentions: { parse: [] },
  };
}

export function buildPromotionMessage({
  rank,
  userId,
  avatarUrl,
  promotedAt = new Date(),
  color = legendsColor(),
}) {
  const date = formatLegendDate(promotedAt);
  const champion = rank === 'champion' || rank === 5;
  if (champion) {
    const embed = new EmbedBuilder()
      .setColor(CHAMPION_COLOR)
      .setTitle('👑 Champion (0.1%)')
      .setDescription(`Crowned ${date}`);
    if (avatarUrl) embed.setThumbnail(avatarUrl);
    return {
      content: `🏆 <@${userId}> ${CHAMPION_PROMOTION}`,
      embeds: [embed],
      allowedMentions: { parse: [], users: [userId] },
    };
  }

  const embed = new EmbedBuilder().setColor(color).setDescription(`Promoted ${date}`);
  if (avatarUrl) embed.setThumbnail(avatarUrl);
  return {
    content: `🔥 <@${userId}> ${LEGEND_PROMOTION}`,
    embeds: [embed],
    allowedMentions: { parse: [], users: [userId] },
  };
}

function embedData(embed) {
  if (!embed) return {};
  if (typeof embed.toJSON === 'function') return embed.toJSON();
  return embed;
}

function embedMarker(embed) {
  const data = embedData(embed);
  return `${data.title || ''}\n${data.description || ''}\n${data.footer?.text || ''}`;
}

export function showcaseNeedsUpdate(existingEmbeds, nextEmbeds) {
  const current = [...(existingEmbeds || [])].map(embedMarker);
  const next = [...(nextEmbeds || [])].map(embedMarker);
  if (current.length !== next.length) return true;
  return current.some((marker, index) => marker !== next[index]);
}

function idList(value) {
  return Array.isArray(value) ? [...new Set(value.filter((id) => /^\d{17,20}$/.test(id)))] : [];
}

function normalizeState(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = null;
    }
  }
  return {
    bootstrapped: value?.bootstrapped === true,
    showcaseMessageId: typeof value?.showcaseMessageId === 'string' ? value.showcaseMessageId : null,
    announcedLegend: idList(value?.announcedLegend ?? value?.announcedPrestige4),
    announcedChampion: idList(value?.announcedChampion ?? value?.announcedPrestige5),
  };
}

function cloneState(state) {
  return {
    bootstrapped: state.bootstrapped,
    showcaseMessageId: state.showcaseMessageId,
    announcedLegend: [...state.announcedLegend],
    announcedChampion: [...state.announcedChampion],
    announcedPrestige4: [...state.announcedLegend],
    announcedPrestige5: [...state.announcedChampion],
  };
}

async function loadState(client, guildId) {
  if (memory.has(guildId)) return cloneState(memory.get(guildId));
  const raw = await client.db.get(storageKey(guildId), null);
  const state = normalizeState(raw);
  memory.set(guildId, cloneState(state));
  return cloneState(state);
}

async function saveState(client, guildId, state) {
  const snapshot = cloneState(state);
  memory.set(guildId, snapshot);
  try {
    const saved = await client.db.set(storageKey(guildId), cloneState(snapshot));
    if (saved === false) logger.error(`Legends state for guild ${guildId} was not saved.`);
  } catch (error) {
    logger.error(`Legends state for guild ${guildId} was not saved:`, error);
  }
}

function isHallOfFameEmbed(embed) {
  const data = embedData(embed);
  const title = data.title || '';
  const description = data.description || '';
  const footer = data.footer?.text || '';
  if (title === SHOWCASE_TITLE || title.includes('Hall of Fame')) return true;
  if (footer.startsWith('Total Legends:')) return true;
  return description.includes(LEGEND_HEADING)
    || description.includes(CHAMPION_HEADING)
    || description.includes(PRESTIGE_4_HEADING)
    || description.includes(PRESTIGE_5_HEADING);
}

function isShowcaseMessage(message, botId) {
  if (!message || message.author?.id !== botId) return false;
  return [...(message.embeds || [])].some((embed) => isHallOfFameEmbed(embed));
}

function oldestMessageId(messages) {
  let oldest = null;
  for (const message of messages) {
    if (!/^\d+$/.test(message?.id || '')) continue;
    if (!oldest || BigInt(message.id) < BigInt(oldest)) oldest = message.id;
  }
  return oldest;
}

async function listShowcaseMessages(channel, botId) {
  const found = [];
  const seen = new Set();
  let before;
  for (let page = 0; page < 5; page += 1) {
    const fetched = await channel.messages.fetch(before ? { limit: 100, before } : { limit: 100 });
    const batch = [...fetched.values()];
    for (const message of batch) {
      if (!message?.id || seen.has(message.id) || !isShowcaseMessage(message, botId)) continue;
      seen.add(message.id);
      found.push(message);
    }
    const oldest = oldestMessageId(batch);
    if (!oldest || oldest === before || batch.length < 100) break;
    before = oldest;
  }
  found.sort((a, b) => {
    const aNumeric = /^\d+$/.test(a.id);
    const bNumeric = /^\d+$/.test(b.id);
    if (!aNumeric || !bNumeric) return 0;
    const diff = BigInt(a.id) - BigInt(b.id);
    if (diff < 0n) return -1;
    if (diff > 0n) return 1;
    return 0;
  });
  return found;
}

function missingPermissions(channel, guild) {
  const me = guild.members?.me;
  if (!me || !channel.permissionsFor) return [];
  const perms = channel.permissionsFor(me);
  if (!perms?.has) return [];
  return REQUIRED_PERMISSIONS.filter(([, bit]) => !perms.has(bit)).map(([name]) => name);
}

async function getLegendChannel(guild, channelId) {
  const channel = guild.channels.cache.get(channelId)
    || await guild.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased?.()) return null;
  return channel;
}

function optionRoleId(options, rank) {
  return firstDefined(options, RANK_CONFIG[rank].optionKeys);
}

function warnUnresolved(guild, resolved) {
  const config = RANK_CONFIG[resolved.rank];
  const envKey = config.envKeys[0];
  if (resolved.reason === 'ambiguous') {
    const list = resolved.matches.map((role) => `${role.name} [${role.id}]`).join(', ');
    logger.warn(`${config.label} matched more than one role (${list}). Set ${envKey} to choose one.`);
    return;
  }
  if (resolved.reason === 'missing-id') {
    logger.warn(`${envKey} is set, but that role is not in the guild.`);
    return;
  }
  const hints = iter(guild.roles.cache)
    .filter((role) => {
      const key = roleNameKey(role.name);
      return isLegendRoleName(role.name)
        || isChampionRoleName(role.name)
        || key.includes('prestige')
        || key.includes('legend')
        || key.includes('champion');
    })
    .map((role) => role.name);
  logger.warn(`${config.label} role not found. Related roles seen: ${hints.join(', ') || 'none'}. Set ${envKey} if the rank name differs.`);
}

async function resolveRanks(guild, options, { quiet = false } = {}) {
  const read = () => ({
    legend: resolveHallRole(guild.roles.cache, 'legend', optionRoleId(options, 'legend')),
    champion: resolveHallRole(guild.roles.cache, 'champion', optionRoleId(options, 'champion')),
  });
  let ranks = read();
  const missUntil = roleMissUntil.get(guild.id) || 0;
  if ((!ranks.legend.role || !ranks.champion.role) && Date.now() >= missUntil) {
    await guild.roles.fetch().catch(() => null);
    ranks = read();
    if (ranks.legend.role && ranks.champion.role) roleMissUntil.delete(guild.id);
    else roleMissUntil.set(guild.id, Date.now() + 5 * 60 * 1000);
  }
  if (!quiet) {
    if (!ranks.legend.role) warnUnresolved(guild, ranks.legend);
    if (!ranks.champion.role) warnUnresolved(guild, ranks.champion);
  }
  return ranks;
}

function avatarUrlOf(user) {
  try {
    return user?.displayAvatarURL?.({ extension: 'png', size: 256 }) || null;
  } catch {
    return null;
  }
}

async function publishShowcase(channel, botId, state, championIds, legendIds) {
  const payload = buildShowcaseMessage({ championIds, legendIds });
  const found = await listShowcaseMessages(channel, botId);
  const keeper = found[0] || null;

  for (const extra of found.slice(1)) {
    try {
      await extra.delete();
      logger.info(`Removed duplicate Hall of Fame message ${extra.id}.`);
    } catch (error) {
      logger.warn(`Could not remove duplicate Hall of Fame message ${extra.id}: ${error.message}`);
    }
  }

  if (keeper) {
    state.showcaseMessageId = keeper.id;
    if (showcaseNeedsUpdate(keeper.embeds, payload.embeds)) {
      const edited = await keeper.edit(payload);
      state.showcaseMessageId = edited?.id || keeper.id;
    }
    logger.info(`Hall of Fame kept message ${state.showcaseMessageId} and removed ${Math.max(found.length - 1, 0)} duplicate(s).`);
    return keeper;
  }

  const sent = await channel.send(payload);
  state.showcaseMessageId = sent.id;
  logger.info(`Hall of Fame posted message ${sent.id}.`);
  return sent;
}

async function announceRank(channel, member, rank) {
  await channel.send(buildPromotionMessage({
    rank,
    userId: member.user.id,
    avatarUrl: avatarUrlOf(member.user),
  }));
}

function showcaseIds(hall) {
  return {
    championIds: hall.champions.map((person) => person.id),
    legendIds: hall.legends.map((person) => person.id),
  };
}

function rankChange(oldMember, newMember, roleId) {
  if (!roleId || !oldMember?.roles?.cache || !newMember?.roles?.cache) return 'unknown';
  if (oldMember === newMember) return 'unknown';
  const had = oldMember.roles.cache.has(roleId);
  const has = newMember.roles.cache.has(roleId);
  if (has && !had) return 'gained';
  if (!has && had) return 'lost';
  return 'unchanged';
}

function withoutDeferred(ids, deferred) {
  if (!deferred?.length) return ids;
  const skip = new Set(deferred);
  return ids.filter((id) => !skip.has(id));
}

function currentMembers(guild, excludeId = null) {
  return iter(guild.members?.cache).filter((member) => {
    const id = member?.user?.id || member?.id;
    return id && id !== excludeId;
  });
}

function rankSummary(resolved, count) {
  if (!resolved.role) return 'not found';
  return `"${resolved.role.name}" [${resolved.role.id}] (${count})`;
}

async function refreshShowcase(client, guild, channelId, ranks, { excludeId = null } = {}) {
  const channel = await getLegendChannel(guild, channelId);
  if (!channel) {
    logger.warn(`Legends log skipped: channel ${channelId} is not a text channel in guild ${guild.id}.`);
    return null;
  }
  const missing = missingPermissions(channel, guild);
  if (missing.length) {
    logger.warn(`Legends log skipped: missing ${missing.join(', ')} in channel ${channelId}.`);
    return null;
  }

  const hall = partitionHallOfFame(
    currentMembers(guild, excludeId),
    ranks.legend.role?.id || null,
    ranks.champion.role?.id || null,
  );
  const { championIds, legendIds } = showcaseIds(hall);
  const state = await loadState(client, guild.id);
  await publishShowcase(channel, client.user.id, state, championIds, legendIds);
  return { channel, hall, state };
}

async function runSync(client, guildId, channelId, options) {
  const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) {
    logger.warn(`Legends log skipped: guild ${guildId} is not available.`);
    return;
  }

  const ranks = await resolveRanks(guild, options);
  if (!ranks.legend.role && !ranks.champion.role) return;

  try {
    await guild.members.fetch();
  } catch (error) {
    logger.error(
      'Legends log could not list members. The bot already requests GuildMembers; the Server Members Intent must stay enabled in the Discord developer portal.',
      error,
    );
    return;
  }

  const refreshed = await refreshShowcase(client, guild, channelId, ranks);
  if (!refreshed) return;

  const { hall, state } = refreshed;
  state.announcedLegend = ranks.legend.role
    ? withoutDeferred(hall.legendHolders, options.deferLegend || options.deferPrestige4)
    : [];
  state.announcedChampion = ranks.champion.role
    ? withoutDeferred(hall.championHolders, options.deferChampion || options.deferPrestige5)
    : [];
  state.bootstrapped = true;
  await saveState(client, guildId, state);
  logger.info(
    `Legends roster saved. Legend ${rankSummary(ranks.legend, hall.legendHolders.length)}. Champion ${rankSummary(ranks.champion, hall.championHolders.length)}.`,
  );
}

async function runMemberUpdate(oldMember, newMember, guildId, channelId, options) {
  if (newMember?.guild?.id !== guildId || newMember.user?.bot) return;
  let state = await loadState(newMember.client, guildId);
  if (!state.bootstrapped) {
    const ranksForDefer = await resolveRanks(newMember.guild, options, { quiet: true });
    const userId = newMember.user.id;
    await runSync(newMember.client, guildId, channelId, {
      ...options,
      deferLegend: rankChange(oldMember, newMember, ranksForDefer.legend.role?.id) === 'gained' ? [userId] : [],
      deferChampion: rankChange(oldMember, newMember, ranksForDefer.champion.role?.id) === 'gained' ? [userId] : [],
    });
    state = await loadState(newMember.client, guildId);
    if (!state.bootstrapped) return;
  }

  const ranks = await resolveRanks(newMember.guild, options, { quiet: true });
  if (!ranks.legend.role && !ranks.champion.role) return;

  const hall = partitionHallOfFame(
    currentMembers(newMember.guild),
    ranks.legend.role?.id || null,
    ranks.champion.role?.id || null,
    newMember,
  );
  const person = {
    legend: hall.legendHolders.includes(newMember.user.id),
    champion: hall.championHolders.includes(newMember.user.id),
  };

  const gainedLegend = Boolean(ranks.legend.role) && person.legend && !state.announcedLegend.includes(newMember.user.id);
  const lostLegend = Boolean(ranks.legend.role) && !person.legend && state.announcedLegend.includes(newMember.user.id);
  const gainedChampion = Boolean(ranks.champion.role) && person.champion && !state.announcedChampion.includes(newMember.user.id);
  const lostChampion = Boolean(ranks.champion.role) && !person.champion && state.announcedChampion.includes(newMember.user.id);
  if (!gainedLegend && !lostLegend && !gainedChampion && !lostChampion) return;

  const channel = await getLegendChannel(newMember.guild, channelId);
  if (!channel) return;
  const missing = missingPermissions(channel, newMember.guild);
  if (missing.length) {
    logger.warn(`Legends log skipped: missing ${missing.join(', ')} in channel ${channelId}.`);
    return;
  }

  const userId = newMember.user.id;
  if (gainedLegend) {
    state.announcedLegend.push(userId);
    await saveState(newMember.client, guildId, state);
    try {
      await announceRank(channel, newMember, 'legend');
    } catch (error) {
      state.announcedLegend = state.announcedLegend.filter((id) => id !== userId);
      await saveState(newMember.client, guildId, state);
      throw error;
    }
    logger.info(`Logged Legend (1%) for ${newMember.user.tag || userId}.`);
  } else if (lostLegend) {
    state.announcedLegend = state.announcedLegend.filter((id) => id !== userId);
    await saveState(newMember.client, guildId, state);
  }

  if (gainedChampion) {
    state.announcedChampion.push(userId);
    await saveState(newMember.client, guildId, state);
    try {
      await announceRank(channel, newMember, 'champion');
    } catch (error) {
      state.announcedChampion = state.announcedChampion.filter((id) => id !== userId);
      await saveState(newMember.client, guildId, state);
      throw error;
    }
    logger.info(`Logged Champion (0.1%) for ${newMember.user.tag || userId}.`);
  } else if (lostChampion) {
    state.announcedChampion = state.announcedChampion.filter((id) => id !== userId);
    await saveState(newMember.client, guildId, state);
  }

  const { championIds, legendIds } = showcaseIds(hall);
  await publishShowcase(channel, newMember.client.user.id, state, championIds, legendIds);
  await saveState(newMember.client, guildId, state);
}

async function runMemberLeave(member, guildId, channelId, options) {
  if (member?.guild?.id !== guildId || member.user?.bot) return;
  const state = await loadState(member.client, guildId);
  if (!state.bootstrapped) return;

  const ranks = await resolveRanks(member.guild, options, { quiet: true });
  if (!ranks.legend.role && !ranks.champion.role) return;

  try {
    await member.guild.members.fetch();
  } catch {
    // Use the remaining cache if a full member list is unavailable.
  }

  const refreshed = await refreshShowcase(member.client, member.guild, channelId, ranks, {
    excludeId: member.user?.id || member.id,
  });
  if (!refreshed) return;

  refreshed.state.announcedLegend = ranks.legend.role ? refreshed.hall.legendHolders : [];
  refreshed.state.announcedChampion = ranks.champion.role ? refreshed.hall.championHolders : [];
  refreshed.state.bootstrapped = true;
  await saveState(member.client, guildId, refreshed.state);
}

export function syncLegendsLog(client, options = {}) {
  const guildId = options.guildId || legendsGuildId();
  const channelId = options.channelId || legendsChannelId();
  return enqueue(guildId, () => runSync(client, guildId, channelId, options))
    .catch((error) => logger.error('Legends showcase sync failed:', error));
}

export function handleLegendsMemberUpdate(oldMember, newMember, options = {}) {
  const guildId = options.guildId || legendsGuildId();
  if (newMember?.guild?.id !== guildId) return Promise.resolve();
  const channelId = options.channelId || legendsChannelId();
  return enqueue(guildId, () => runMemberUpdate(oldMember, newMember, guildId, channelId, options))
    .catch((error) => logger.error('Legends promotion log failed:', error));
}

export function handleLegendsMemberLeave(member, options = {}) {
  const guildId = options.guildId || legendsGuildId();
  if (member?.guild?.id !== guildId) return Promise.resolve();
  const channelId = options.channelId || legendsChannelId();
  return enqueue(guildId, () => runMemberLeave(member, guildId, channelId, options))
    .catch((error) => logger.error('Legends leave update failed:', error));
}
