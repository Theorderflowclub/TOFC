import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { pgConfig } from '../src/config/database/postgres.js';
import { indexStatements, tableStatements, triggerDefinitions } from '../src/utils/database/schema.js';
import { createXmlStore } from '../src/services/intradayXmlStore.js';

const { Pool } = pg;

test('schema statements create additive intraday XML tables without dropping existing ones', () => {
  const sql = tableStatements.join('\n');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS guilds/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS cache_data/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS intraday_xml_sessions/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS intraday_xml_downloads/);
  assert.match(sql, /session_date DATE PRIMARY KEY/);
  assert.match(sql, /xml_content TEXT NOT NULL/);
  assert.match(sql, /discord_display_name VARCHAR\(100\)/);
  assert.match(sql, /downloaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/);
  assert.match(sql, /REFERENCES intraday_xml_sessions\(session_date\)/);
  assert.equal(sql.includes('DROP TABLE'), false);
  assert.equal(pgConfig.tables.intraday_xml_sessions, 'intraday_xml_sessions');
  assert.equal(pgConfig.tables.intraday_xml_downloads, 'intraday_xml_downloads');
  assert.equal(indexStatements.some((statement) => statement.includes('idx_intraday_xml_downloads_session_date')), true);
  assert.equal(triggerDefinitions.some((trigger) => trigger.table === 'intraday_xml_sessions'), true);
});

test('intraday XML tables apply cleanly on Postgres and aggregate downloads', async (t) => {
  const url = process.env.POSTGRES_URL || 'postgresql://titanbot:titanbot@127.0.0.1:5432/titanbot';
  const pool = new Pool({ connectionString: url, ssl: false, connectionTimeoutMillis: 1500 });
  try {
    await pool.query('SELECT 1');
  } catch {
    await pool.end().catch(() => {});
    t.skip('Postgres is not available');
    return;
  }

  try {
    for (const statement of tableStatements) {
      await pool.query(statement);
    }
    for (const statement of tableStatements) {
      await pool.query(statement);
    }
    for (const statement of indexStatements) {
      await pool.query(statement);
    }

    const tables = await pool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name IN ('guilds', 'intraday_xml_sessions', 'intraday_xml_downloads')
       ORDER BY table_name`,
    );
    assert.deepEqual(tables.rows.map((row) => row.table_name), [
      'guilds',
      'intraday_xml_downloads',
      'intraday_xml_sessions',
    ]);

    await pool.query('DELETE FROM intraday_xml_downloads');
    await pool.query('DELETE FROM intraday_xml_sessions');

    const store = createXmlStore(pool);
    await store.upsertSession({
      sessionDate: '2026-12-21',
      filename: 'intraday-levels-2026-12-21.xml',
      xmlContent: '<levels day="21"/>',
      channelId: '1505682147485155478',
    });
    await store.upsertSession({
      sessionDate: '2026-12-22',
      filename: 'intraday-levels-2026-12-22.xml',
      xmlContent: '<levels day="22"/>',
      summaryFilename: 'summary.txt',
      summaryContent: 'hello',
      channelId: '1505682147485155478',
    });
    await store.upsertSession({
      sessionDate: '2026-12-22',
      filename: 'intraday-levels-2026-12-22.xml',
      xmlContent: '<levels day="22" updated="1"/>',
      channelId: '1505682147485155478',
    });

    const stored = await store.getSession('2026-12-22');
    assert.equal(stored.xml_content, '<levels day="22" updated="1"/>');
    assert.equal(stored.session_date, '2026-12-22');

    await store.logDownload({
      sessionDate: '2026-12-22',
      discordUserId: '111111111111111111',
      discordUsername: 'ada',
      discordDisplayName: 'Ada',
      channelId: '1505682147485155478',
      messageId: '123456789012345678',
    });
    await store.logDownload({
      sessionDate: '2026-12-22',
      discordUserId: '111111111111111111',
      discordUsername: 'ada',
      discordDisplayName: 'Ada',
    });
    await store.logDownload({
      sessionDate: '2026-12-22',
      discordUserId: '222222222222222222',
      discordUsername: 'bea',
      discordDisplayName: null,
    });

    const stats = await store.getDownloadStats('2026-12-22');
    assert.equal(stats.totalDownloads, 3);
    assert.equal(stats.uniqueMembers, 2);
    assert.equal(stats.members.length, 2);
    const ada = stats.members.find((member) => member.discordUserId === '111111111111111111');
    assert.equal(ada.downloadCount, 2);
    assert.equal(ada.discordUsername, 'ada');
    assert.ok(ada.firstDownloadedAt);
    assert.ok(ada.lastDownloadedAt);

    const days = await store.listRecentDownloadSummaries(30);
    assert.equal(days[0].sessionDate, '2026-12-22');
    assert.equal(days[0].totalDownloads, 3);
    assert.equal(days[0].uniqueMembers, 2);
    assert.equal(days[1].sessionDate, '2026-12-21');
    assert.equal(days[1].totalDownloads, 0);
  } finally {
    await pool.query('DELETE FROM intraday_xml_downloads').catch(() => {});
    await pool.query('DELETE FROM intraday_xml_sessions').catch(() => {});
    await pool.end();
  }
});
