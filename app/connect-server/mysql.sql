CREATE TABLE IF NOT EXISTS app_settings (
  setting VARCHAR(40) PRIMARY KEY, value VARCHAR(128) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS leads (
  id CHAR(36) PRIMARY KEY, session_id CHAR(36) NOT NULL UNIQUE,
  created_at CHAR(24) NOT NULL, updated_at CHAR(24) NOT NULL,
  name VARCHAR(100) NOT NULL, company VARCHAR(120) NOT NULL,
  business_sector VARCHAR(120) NOT NULL, email VARCHAR(254) NOT NULL,
  phone VARCHAR(16) NOT NULL, contact_objective VARCHAR(24) NOT NULL,
  interests TEXT NOT NULL, message TEXT NOT NULL,
  source_page VARCHAR(180) NOT NULL, source_cta VARCHAR(24) NOT NULL, referrer TEXT NOT NULL,
  utm_source VARCHAR(120) NOT NULL, utm_medium VARCHAR(120) NOT NULL, utm_campaign VARCHAR(120) NOT NULL,
  utm_content VARCHAR(120) NOT NULL, utm_term VARCHAR(120) NOT NULL, status VARCHAR(32) NOT NULL DEFAULT 'Novo',
  privacy_notice_version VARCHAR(80) NOT NULL, privacy_notice_at CHAR(24) NOT NULL,
  conversion_action VARCHAR(16), conversion_clicked_at CHAR(24),
  email_notification_status VARCHAR(16) NOT NULL DEFAULT 'pendente',
  webhook_status VARCHAR(16) NOT NULL DEFAULT 'desativado'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS events (
  session_id CHAR(36) NOT NULL, event VARCHAR(36) NOT NULL, step SMALLINT NOT NULL DEFAULT 0,
  created_at CHAR(24) NOT NULL, PRIMARY KEY (session_id, event, step)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS outbox (
  id CHAR(36) PRIMARY KEY, lead_id CHAR(36) NOT NULL,
  kind VARCHAR(12) NOT NULL, event VARCHAR(36) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pendente', attempts SMALLINT NOT NULL DEFAULT 0, retry_at BIGINT NOT NULL,
  UNIQUE KEY outbox_once (lead_id, kind, event),
  KEY outbox_due (status, retry_at),
  FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
