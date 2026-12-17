'use strict';

const path = require('node:path');

/**
 * 生产部署：cd /data/jinglei-chat && pm2 start integrations/mcp/ecosystem.config.js --env production
 * 本服务只监听本机回环，由 nginx 以 https://trimdata.cn:2006/jinglei-mcp/ 对外反代。
 */
module.exports = {
  apps: [{
    name: 'jinglei-mcp',
    script: 'integrations/mcp/http-server.js',
    cwd: path.resolve(__dirname, '..', '..'),
    interpreter: 'node',
    env: {
      NODE_ENV: 'production',
      JINGLEI_MCP_HOST: '127.0.0.1',
      JINGLEI_MCP_PORT: '3007',
      JINGLEI_BASE_URL: 'http://127.0.0.1:3006',
      JINGLEI_MCP_PUBLIC_URL: 'https://trimdata.cn:2006/jinglei-mcp',
      JINGLEI_SESSION_FILE: '/data/jinglei-chat/.mcp-session.json',
    },
  }],
};
