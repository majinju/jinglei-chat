'use strict';

/**
 * 本地演示数据（可重复执行，幂等）
 * ------------------------------------------------------------------
 * 用法：npm run seed:demo
 * 作用：创建一个管理员、两个演示账号、互加好友、一段私聊、一个示例会议，
 *       让新 clone 的项目无需手工点一遍就能看到完整界面。
 * 账号：
 *   demo1 / Demo@123456   手机 13800000001  邮箱 demo1@example.com
 *   demo2 / Demo@123456   手机 13800000002  邮箱 demo2@example.com
 * 管理员由 db:init 创建（手机/邮箱见 .env 的 SEED_*）。
 *
 * P16：数据层二选一——不配 MYSQL_HOST 写本地 SQLite，配了就直接写 MySQL。
 */

const bcrypt = require('bcryptjs');
const {
  createDb, migrate, seedAdmin, seedSystemAccount, linkSystemFriend,
  createUser, findUserByAccount, publicUser,
  upsertConversation, nextSeq, appendMessage,
  sendFriendRequest, acceptFriendRequest,
  createMeeting, isRoomActive,
} = require('../../lib/db');
const { loadConfig } = require('../../lib/config');

const DEMO_PASSWORD = 'Demo@123456';
const DEMO_USERS = [
  { phone: '13800000001', email: 'demo1@example.com', name: '演示用户甲' },
  { phone: '13800000002', email: 'demo2@example.com', name: '演示用户乙' },
];
const DEMO_ROOM = 'DEMO01';

async function ensureUser(db, info, passwordHash) {
  const existing = (await findUserByAccount(db, info.phone)) || (await findUserByAccount(db, info.email));
  if (existing) return { user: existing, created: false };
  const user = await createUser(db, { ...info, passwordHash });
  return { user, created: true };
}

async function main() {
  const config = loadConfig();
  const db = createDb({
    dataDir: config.data.dir,
    mysql: config.mysql.enabled ? config.mysql : null,
  });
  config.__db = db;
  await migrate(db);

  // 1) 管理员 + 系统消息账号
  const adminSeed = await seedAdmin(db, config.auth.seed);
  await seedSystemAccount(db, config.auth.system);
  const adminUser = await findUserByAccount(db, config.auth.seed.email);

  // 2) 两个演示账号
  const hash = bcrypt.hashSync(DEMO_PASSWORD, 10);
  const users = [];
  for (const info of DEMO_USERS) users.push((await ensureUser(db, info, hash)).user);

  // 3) 互加好友（双向 accepted）+ 系统账号好友
  const [a, b] = users;
  await sendFriendRequest(db, a.id, b.id);
  await acceptFriendRequest(db, b.id, a.id);
  for (const u of users) await linkSystemFriend(db, u.id);
  if (adminUser) await linkSystemFriend(db, adminUser.id);

  // 4) 一段私聊（已有消息则跳过，避免重复堆积）
  const convId = await upsertConversation(db, { type: 'dm', userA: a.id, userB: b.id });
  const existing = await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conv_id=?').get(convId);
  if (!Number(existing?.n || 0)) {
    const seedMessages = [
      { uid: a.id, text: '你好，这是一条演示消息', kind: 'text' },
      { uid: b.id, text: '收到，本地数据初始化完成 ✅', kind: 'text' },
      { uid: a.id, text: '可以在「会议」页用 DEMO01 试多人会议', kind: 'text' },
    ];
    for (let i = 0; i < seedMessages.length; i += 1) {
      const m = seedMessages[i];
      await appendMessage(db, {
        convId,
        senderId: m.uid,
        kind: m.kind,
        content: m.text,
        clientMid: `seed-${i}`,
        createdAt: new Date(Date.now() - (seedMessages.length - i) * 60_000).toISOString(),
      });
    }
  }

  // 5) 示例会议（有效则复用）
  if (!(await isRoomActive(db, DEMO_ROOM))) {
    await createMeeting(db, {
      roomId: DEMO_ROOM,
      topic: '演示会议',
      hostId: a.id,
      scheduledStart: Date.now(),
      scheduledEnd: Date.now() + 3600_000,
    });
  }

  await db.close();

  console.log('\n================ 演示数据已就绪 ================');
  console.log(`数据源：${config.mysql.enabled ? `MySQL ${config.mysql.host}/${config.mysql.database}` : `SQLite ${config.data.dir}`}`);
  console.log(`管理员：${config.auth.seed.phone} / ${config.auth.seed.email}`);
  if (adminSeed.plainPassword) console.log(`管理员初始密码（仅显示这一次）：${adminSeed.plainPassword}`);
  else console.log('管理员密码：已存在（或由 SEED_PASSWORD 指定）');
  console.log(`演示账号：${publicUser(a).phone} / ${DEMO_PASSWORD}（${publicUser(a).name}）`);
  console.log(`演示账号：${publicUser(b).phone} / ${DEMO_PASSWORD}（${publicUser(b).name}）`);
  console.log(`示例会议号：${DEMO_ROOM}（有效期 1 小时）`);
  console.log('===============================================\n');
}

main().catch((err) => {
  console.error('[seed:demo] 失败：', err?.message || err);
  process.exitCode = 1;
});
