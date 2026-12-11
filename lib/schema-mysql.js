'use strict';

/**
 * MySQL 建表 DDL（与 lib/db.js 的 SQLite DDL 一一对应）
 * ------------------------------------------------------------------
 * 只在 MySQL 模式下执行；SQLite 模式走 db.js 的 migrate()。
 */

const MYSQL_DDL = `
CREATE TABLE IF NOT EXISTS users(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  phone VARCHAR(128) NOT NULL UNIQUE,
  email VARCHAR(191) NOT NULL UNIQUE,
  name VARCHAR(191) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  verified INT DEFAULT 0,
  created_at VARCHAR(64) NOT NULL,
  avatar_url VARCHAR(191) NULL,
  account_type INT NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS email_codes(
  email VARCHAR(191) NOT NULL PRIMARY KEY,
  code VARCHAR(32) NOT NULL,
  expires_at BIGINT NOT NULL,
  attempts INT DEFAULT 0,
  sent_at BIGINT DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS sessions(
  token VARCHAR(128) NOT NULL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS conversations(
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  type VARCHAR(32) NOT NULL,
  room_id VARCHAR(128),
  user_a BIGINT,
  user_b BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE KEY idx_conversations_pair (user_a, user_b)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS messages(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  conv_id VARCHAR(191) NOT NULL,
  sender_id BIGINT NOT NULL,
  kind VARCHAR(64) NOT NULL,
  content LONGTEXT,
  meta LONGTEXT,
  client_mid VARCHAR(128),
  seq BIGINT NOT NULL,
  created_at VARCHAR(64) NOT NULL,
  KEY idx_messages_conv_seq (conv_id, seq),
  UNIQUE KEY idx_messages_conv_mid (conv_id, client_mid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS chat_groups(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(191) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  owner_id BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS chat_group_members(
  group_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT 'member',
  joined_at BIGINT NOT NULL,
  PRIMARY KEY (group_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- P21：智能体记忆——按 (终端用户, 智能体账号) 隔离
CREATE TABLE IF NOT EXISTS agent_memories(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  agent_user_id BIGINT NOT NULL,
  content TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  KEY idx_agent_memories_pair (user_id, agent_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- P23：LangGraph 人工确认记录与图状态（重启后仍可审批）
CREATE TABLE IF NOT EXISTS agent_approval_state(
  id TINYINT NOT NULL PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS agent_graph_state(
  id TINYINT NOT NULL PRIMARY KEY,
  storage_json TEXT NOT NULL,
  writes_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- P24：管理员可视化编排的流程定义
CREATE TABLE IF NOT EXISTS agent_flows(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(191) NOT NULL,
  agent_user_id BIGINT NOT NULL DEFAULT 0,
  definition_json LONGTEXT NOT NULL,
  enabled INT NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  KEY idx_agent_flows_agent (agent_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- 智能体参会（Phase 0）：与 lib/db.js 的 SQLite DDL 一一对应，必须双写同步
CREATE TABLE IF NOT EXISTS agent_participations(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  agent_user_id BIGINT NOT NULL,
  scope VARCHAR(32) NOT NULL,
  scope_id VARCHAR(191) NOT NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'PRESENT',
  role VARCHAR(32) NOT NULL DEFAULT 'guest',
  joined_at BIGINT NOT NULL,
  last_spoke_at BIGINT,
  ended_at BIGINT,
  meta_json TEXT NOT NULL,
  KEY idx_agent_part_scope (scope, scope_id, ended_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS agent_speech_events(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  participation_id BIGINT NOT NULL,
  direction VARCHAR(16) NOT NULL,
  transcript LONGTEXT,
  reply LONGTEXT,
  asr_ms BIGINT NOT NULL DEFAULT 0,
  llm_ms BIGINT NOT NULL DEFAULT 0,
  tts_ms BIGINT NOT NULL DEFAULT 0,
  segments_json TEXT NOT NULL,
  degraded_code VARCHAR(64),
  created_at BIGINT NOT NULL,
  KEY idx_agent_speech_part (participation_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS friendships(
  user_a BIGINT NOT NULL,
  user_b BIGINT NOT NULL,
  status VARCHAR(32) NOT NULL,
  requester BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  remark_a TEXT NULL,
  note_a TEXT NULL,
  remark_b TEXT NULL,
  note_b TEXT NULL,
  PRIMARY KEY (user_a, user_b)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS contact_groups(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  name VARCHAR(191) NOT NULL,
  UNIQUE KEY uk_group_user_name (user_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS group_members(
  group_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  PRIMARY KEY (group_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS conv_reads(
  conv_id VARCHAR(191) NOT NULL,
  user_id BIGINT NOT NULL,
  last_read_seq BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (conv_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS meetings(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  room_id VARCHAR(64) NOT NULL UNIQUE,
  topic VARCHAR(255),
  host_id BIGINT NOT NULL,
  scheduled_start BIGINT,
  scheduled_end BIGINT,
  password_hash VARCHAR(255),
  status VARCHAR(32) NOT NULL DEFAULT 'scheduled',
  created_at BIGINT NOT NULL,
  started_at BIGINT,
  ended_at BIGINT,
  KEY idx_meetings_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS call_records(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  scope VARCHAR(32) NOT NULL,
  peer_id BIGINT,
  room_id VARCHAR(64),
  kind VARCHAR(64) NOT NULL,
  started_at BIGINT NOT NULL,
  duration_sec INT NOT NULL DEFAULT 0,
  file_path VARCHAR(512),
  created_at BIGINT NOT NULL,
  KEY idx_call_records_user (user_id, started_at),
  KEY idx_call_records_peer (peer_id, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS moments_posts(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  content MEDIUMTEXT NOT NULL,
  images MEDIUMTEXT NOT NULL,
  created_at BIGINT NOT NULL,
  KEY idx_moments_posts_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS moments_likes(
  post_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (post_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS moments_comments(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  post_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  content VARCHAR(1024) NOT NULL,
  created_at BIGINT NOT NULL,
  KEY idx_moments_comments_post (post_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS duty_flags(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  flag VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(191) NOT NULL DEFAULT '',
  default_group VARCHAR(64) NOT NULL DEFAULT 'default',
  enabled INT NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS duty_groups(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  flag VARCHAR(64) NOT NULL,
  name VARCHAR(64) NOT NULL,
  priority INT NOT NULL DEFAULT 0,
  UNIQUE KEY uk_duty_group_flag_name (flag, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS duty_members(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  group_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  on_duty INT NOT NULL DEFAULT 1,
  priority INT NOT NULL DEFAULT 0,
  last_assigned_at BIGINT NOT NULL DEFAULT 0,
  UNIQUE KEY uk_duty_member_group_user (group_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS duty_callers(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  flag VARCHAR(64) NOT NULL,
  caller_account VARCHAR(128) NOT NULL,
  group_name VARCHAR(64) NOT NULL,
  device_user_id BIGINT NOT NULL DEFAULT 0,
  UNIQUE KEY uk_duty_caller_flag_account (flag, caller_account),
  KEY idx_duty_caller_flag (flag),
  KEY idx_duty_caller_account (caller_account)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS duty_tickets(
  ticket_hash VARCHAR(128) NOT NULL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  flag VARCHAR(64) NOT NULL DEFAULT 'duty',
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  target_user_id BIGINT NOT NULL DEFAULT 0,
  parent_origin VARCHAR(512) NOT NULL DEFAULT ''
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS agents(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL UNIQUE,
  name VARCHAR(191) NOT NULL,
  description TEXT NULL,
  avatar_url VARCHAR(512) NULL,
  system_prompt TEXT NULL,
  model VARCHAR(128) NULL,
  temperature DOUBLE DEFAULT 0.7,
  max_tokens INT DEFAULT 1024,
  tools_json TEXT NULL,
  welcome_message TEXT NULL,
  automation_json TEXT NULL,
  memory_rules_json TEXT NULL,
  enabled INT NOT NULL DEFAULT 1,
  created_by BIGINT NULL,
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS model_providers(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(191) NOT NULL UNIQUE,
  base_url VARCHAR(512) NOT NULL,
  api_key VARCHAR(512) NOT NULL DEFAULT '',
  models_json TEXT NOT NULL,
  fetched_models_json TEXT NOT NULL,
  enabled INT NOT NULL DEFAULT 1,
  is_default INT NOT NULL DEFAULT 0,
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS skills(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(191) NOT NULL UNIQUE,
  description TEXT NULL,
  content TEXT NOT NULL,
  enabled INT NOT NULL DEFAULT 1,
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS mcp_servers(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(191) NOT NULL UNIQUE,
  command VARCHAR(512) NOT NULL,
  args_json TEXT NULL,
  cwd VARCHAR(512) NULL,
  env_json TEXT NULL,
  enabled INT NOT NULL DEFAULT 1,
  tools_json TEXT NULL,
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS open_services(
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  service_key VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(191) NOT NULL DEFAULT '',
  mode VARCHAR(16) NOT NULL DEFAULT 'hosted',
  endpoint VARCHAR(512) NOT NULL DEFAULT '',
  callback_token VARCHAR(128) NOT NULL DEFAULT '',
  enabled INT NOT NULL DEFAULT 1,
  prefer_local INT NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
`;

module.exports = { MYSQL_DDL };
