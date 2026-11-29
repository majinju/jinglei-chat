'use strict';

/** 管理员为智能体上传头像（二进制），落 avatars 目录并同步 users.avatar_url。 */
function createAvatarHandler(ctx) { return avatarUpload(ctx); }

function imageKind(buf) {
  if (!buf || buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return { ext: 'jpg' };
  if (buf[0] === 0x89 && buf[1] === 0x50) return { ext: 'png' };
  if (buf[0] === 0x47 && buf[1] === 0x49) return { ext: 'gif' };
  if (buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42) return { ext: 'webp' };
  return null;
}

function avatarUpload({ db, store, sendJson, readBinary, avatarDir }) {
  return async function handleAvatar(req, res) {
    try {
      if (!avatarDir) { sendJson(res, 501, { error: 'NO_DIR' }); return true; }
      const q = new URL(req.url || '/', 'http://localhost').searchParams;
      const agent = await store.getAgentById(Number(q.get('agentId')));
      if (!agent) { sendJson(res, 400, { error: 'BAD_AGENT' }); return true; }
      const buf = await readBinary(req, 5 * 1024 * 1024);
      const kind = imageKind(buf);
      if (!kind) { sendJson(res, 400, { error: 'BAD_IMAGE' }); return true; }
      const fs = require('node:fs');
      const path = require('node:path');
      const crypto = require('node:crypto');
      const { updateUserAvatar } = require('../db');
      fs.mkdirSync(avatarDir, { recursive: true });
      const name = `${agent.userId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${kind.ext}`;
      await fs.promises.writeFile(path.join(avatarDir, name), buf);
      const url = `/api/avatar/${name}`;
      await updateUserAvatar(db, agent.userId, url);
      await store.updateAgent(agent.id, { avatarUrl: url });
      sendJson(res, 200, { ok: true, url });
      return true;
    } catch (err) {
      sendJson(res, 400, { error: 'UPLOAD_FAILED', message: err?.message });
      return true;
    }
  };
}


