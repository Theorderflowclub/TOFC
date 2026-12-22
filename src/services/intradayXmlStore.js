import { pgConfig } from '../config/database/postgres.js';

const sessions = pgConfig.tables.intraday_xml_sessions;
const downloads = pgConfig.tables.intraday_xml_downloads;
const SESSION_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidSessionDate(value) {
  if (typeof value !== 'string' || !SESSION_DATE.test(value)) return false;
  const [, yearText, monthText, dayText] = SESSION_DATE.exec(value);
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

export function formatSessionDate(value) {
  if (typeof value === 'string' && isValidSessionDate(value.slice(0, 10)) && (value.length === 10 || value[10] === 'T' || value[10] === ' ')) {
    return value.slice(0, 10);
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getUTCFullYear();
    const month = String(value.getUTCMonth() + 1).padStart(2, '0');
    const day = String(value.getUTCDate()).padStart(2, '0');
    const formatted = `${year}-${month}-${day}`;
    return isValidSessionDate(formatted) ? formatted : null;
  }
  return null;
}

export function toIsoTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function resolvePostgresPool(client) {
  const pool = client?.db?.db?.pool || client?.db?.pool || client?.pool;
  if (pool && typeof pool.query === 'function') return pool;
  return null;
}

export function resolveXmlStore(client) {
  if (client?.xmlStore && typeof client.xmlStore.getSession === 'function') {
    return client.xmlStore;
  }
  const pool = resolvePostgresPool(client);
  return pool ? createXmlStore(pool) : null;
}

function requireQueryable(queryable) {
  if (!queryable || typeof queryable.query !== 'function') {
    throw new Error('XML store requires a Postgres queryable');
  }
  return queryable;
}

export function createXmlStore(queryable) {
  const db = requireQueryable(queryable);

  return {
    async upsertSession({
      sessionDate,
      filename,
      xmlContent,
      summaryFilename = null,
      summaryContent = null,
      channelId = null,
      messageId = null,
    }) {
      const result = await db.query(
        `INSERT INTO ${sessions} (
            session_date, filename, xml_content, summary_filename, summary_content, channel_id, message_id
         ) VALUES ($1::date, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (session_date) DO UPDATE SET
            filename = EXCLUDED.filename,
            xml_content = EXCLUDED.xml_content,
            summary_filename = EXCLUDED.summary_filename,
            summary_content = EXCLUDED.summary_content,
            channel_id = EXCLUDED.channel_id,
            message_id = COALESCE(EXCLUDED.message_id, ${sessions}.message_id),
            updated_at = NOW()
         RETURNING session_date::text AS session_date, filename, channel_id, message_id`,
        [sessionDate, filename, xmlContent, summaryFilename, summaryContent, channelId, messageId],
      );
      return result.rows[0] || null;
    },

    async updateMessage({ sessionDate, channelId, messageId }) {
      const result = await db.query(
        `UPDATE ${sessions}
         SET channel_id = $2, message_id = $3, updated_at = NOW()
         WHERE session_date = $1::date
         RETURNING session_date::text AS session_date, filename, channel_id, message_id`,
        [sessionDate, channelId, messageId],
      );
      return result.rows[0] || null;
    },

    async getSession(sessionDate) {
      const result = await db.query(
        `SELECT session_date::text AS session_date,
                filename,
                xml_content,
                summary_filename,
                summary_content,
                channel_id,
                message_id,
                created_at,
                updated_at
         FROM ${sessions}
         WHERE session_date = $1::date`,
        [sessionDate],
      );
      return result.rows[0] || null;
    },

    async logDownload({
      sessionDate,
      discordUserId,
      discordUsername,
      discordDisplayName = null,
      channelId = null,
      messageId = null,
    }) {
      const result = await db.query(
        `INSERT INTO ${downloads} (
            session_date, discord_user_id, discord_username, discord_display_name, channel_id, message_id
         ) VALUES ($1::date, $2, $3, $4, $5, $6)
         RETURNING id, downloaded_at`,
        [sessionDate, discordUserId, discordUsername, discordDisplayName, channelId, messageId],
      );
      return result.rows[0] || null;
    },

    async getDownloadStats(sessionDate) {
      const session = await this.getSession(sessionDate);
      if (!session) return null;

      const totals = await db.query(
        `SELECT COUNT(*)::int AS total_downloads,
                COUNT(DISTINCT discord_user_id)::int AS unique_members
         FROM ${downloads}
         WHERE session_date = $1::date`,
        [sessionDate],
      );
      const members = await db.query(
        `SELECT discord_user_id,
                (ARRAY_AGG(discord_username ORDER BY downloaded_at DESC, id DESC))[1] AS discord_username,
                COUNT(*)::int AS download_count,
                MIN(downloaded_at) AS first_downloaded_at,
                MAX(downloaded_at) AS last_downloaded_at
         FROM ${downloads}
         WHERE session_date = $1::date
         GROUP BY discord_user_id
         ORDER BY MAX(downloaded_at) DESC, discord_user_id ASC`,
        [sessionDate],
      );

      return {
        sessionDate,
        filename: session.filename,
        totalDownloads: totals.rows[0]?.total_downloads || 0,
        uniqueMembers: totals.rows[0]?.unique_members || 0,
        members: members.rows.map((row) => ({
          discordUserId: row.discord_user_id,
          discordUsername: row.discord_username,
          downloadCount: row.download_count,
          firstDownloadedAt: toIsoTimestamp(row.first_downloaded_at),
          lastDownloadedAt: toIsoTimestamp(row.last_downloaded_at),
        })),
      };
    },

    async listRecentDownloadSummaries(days = 30) {
      const windowDays = Number.isInteger(days) && days > 0 ? days : 30;
      const result = await db.query(
        `SELECT s.session_date::text AS session_date,
                s.filename,
                COUNT(d.id)::int AS total_downloads,
                COUNT(DISTINCT d.discord_user_id)::int AS unique_members
         FROM ${sessions} s
         LEFT JOIN ${downloads} d ON d.session_date = s.session_date
         WHERE s.session_date >= (CURRENT_DATE - ($1::int - 1))
         GROUP BY s.session_date, s.filename
         ORDER BY s.session_date DESC`,
        [windowDays],
      );
      return result.rows.map((row) => ({
        sessionDate: row.session_date,
        filename: row.filename,
        uniqueMembers: row.unique_members,
        totalDownloads: row.total_downloads,
      }));
    },
  };
}

export function createMemoryXmlStore() {
  const sessionsByDate = new Map();
  const downloadRows = [];
  let nextId = 1;

  return {
    sessionsByDate,
    downloadRows,
    async upsertSession(payload) {
      const existing = sessionsByDate.get(payload.sessionDate);
      const now = new Date();
      const row = {
        session_date: payload.sessionDate,
        filename: payload.filename,
        xml_content: payload.xmlContent,
        summary_filename: payload.summaryFilename ?? null,
        summary_content: payload.summaryContent ?? null,
        channel_id: payload.channelId ?? existing?.channel_id ?? null,
        message_id: payload.messageId ?? existing?.message_id ?? null,
        created_at: existing?.created_at || now,
        updated_at: now,
      };
      sessionsByDate.set(payload.sessionDate, row);
      return {
        session_date: row.session_date,
        filename: row.filename,
        channel_id: row.channel_id,
        message_id: row.message_id,
      };
    },
    async updateMessage({ sessionDate, channelId, messageId }) {
      const existing = sessionsByDate.get(sessionDate);
      if (!existing) return null;
      existing.channel_id = channelId;
      existing.message_id = messageId;
      existing.updated_at = new Date();
      return {
        session_date: existing.session_date,
        filename: existing.filename,
        channel_id: existing.channel_id,
        message_id: existing.message_id,
      };
    },
    async getSession(sessionDate) {
      return sessionsByDate.get(sessionDate) || null;
    },
    async logDownload(payload) {
      if (!sessionsByDate.has(payload.sessionDate)) {
        const error = new Error('insert or update on table violates foreign key constraint');
        error.code = '23503';
        throw error;
      }
      const row = {
        id: nextId,
        session_date: payload.sessionDate,
        discord_user_id: payload.discordUserId,
        discord_username: payload.discordUsername,
        discord_display_name: payload.discordDisplayName ?? null,
        channel_id: payload.channelId ?? null,
        message_id: payload.messageId ?? null,
        downloaded_at: new Date(),
      };
      nextId += 1;
      downloadRows.push(row);
      return { id: row.id, downloaded_at: row.downloaded_at };
    },
    async getDownloadStats(sessionDate) {
      const session = sessionsByDate.get(sessionDate);
      if (!session) return null;
      const rows = downloadRows.filter((row) => row.session_date === sessionDate);
      const byUser = new Map();
      for (const row of rows) {
        const current = byUser.get(row.discord_user_id) || {
          discordUserId: row.discord_user_id,
          discordUsername: row.discord_username,
          downloadCount: 0,
          firstDownloadedAt: row.downloaded_at,
          lastDownloadedAt: row.downloaded_at,
        };
        current.downloadCount += 1;
        current.discordUsername = row.discord_username;
        if (row.downloaded_at < current.firstDownloadedAt) current.firstDownloadedAt = row.downloaded_at;
        if (row.downloaded_at > current.lastDownloadedAt) current.lastDownloadedAt = row.downloaded_at;
        byUser.set(row.discord_user_id, current);
      }
      const members = [...byUser.values()]
        .sort((left, right) => right.lastDownloadedAt - left.lastDownloadedAt || left.discordUserId.localeCompare(right.discordUserId))
        .map((member) => ({
          ...member,
          firstDownloadedAt: toIsoTimestamp(member.firstDownloadedAt),
          lastDownloadedAt: toIsoTimestamp(member.lastDownloadedAt),
        }));
      return {
        sessionDate,
        filename: session.filename,
        totalDownloads: rows.length,
        uniqueMembers: members.length,
        members,
      };
    },
    async listRecentDownloadSummaries() {
      return [...sessionsByDate.values()]
        .sort((left, right) => right.session_date.localeCompare(left.session_date))
        .map((session) => {
          const rows = downloadRows.filter((row) => row.session_date === session.session_date);
          return {
            sessionDate: session.session_date,
            filename: session.filename,
            uniqueMembers: new Set(rows.map((row) => row.discord_user_id)).size,
            totalDownloads: rows.length,
          };
        });
    },
  };
}
