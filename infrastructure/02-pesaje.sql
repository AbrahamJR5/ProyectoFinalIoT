-- Tablas adicionales para la plataforma compartida. No modifica existencias.
CREATE TABLE IF NOT EXISTS ps_scales (
 id TINYINT UNSIGNED PRIMARY KEY,
 active_session_id CHAR(36) NULL
) ENGINE=InnoDB;

-- Compatibilidad con la versión anterior. También se puede ejecutar este archivo
-- directamente como administrador, con la base picksense seleccionada.
SET @ps_has_weight_mode = (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
 WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ps_movements' AND COLUMN_NAME='modo'
 AND LOCATE('peso',COLUMN_TYPE)>0);
SET @ps_sql = IF(@ps_has_weight_mode=0,
 'ALTER TABLE ps_movements MODIFY modo ENUM(''manual'',''predeterminado'',''peso'') NOT NULL',
 'SELECT 1');
PREPARE ps_statement FROM @ps_sql;
EXECUTE ps_statement;
DEALLOCATE PREPARE ps_statement;

SET @ps_has_weight_column = (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
 WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ps_movements' AND COLUMN_NAME='weight_session_id');
SET @ps_sql = IF(@ps_has_weight_column=0,
 'ALTER TABLE ps_movements ADD COLUMN weight_session_id CHAR(36) NULL', 'SELECT 1');
PREPARE ps_statement FROM @ps_sql;
EXECUTE ps_statement;
DEALLOCATE PREPARE ps_statement;

SET @ps_has_weight_index = (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
 WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ps_movements' AND INDEX_NAME='uq_ps_weight_session');
SET @ps_sql = IF(@ps_has_weight_index=0,
 'ALTER TABLE ps_movements ADD UNIQUE KEY uq_ps_weight_session (weight_session_id)', 'SELECT 1');
PREPARE ps_statement FROM @ps_sql;
EXECUTE ps_statement;
DEALLOCATE PREPARE ps_statement;

INSERT INTO ps_scales (id,active_session_id) VALUES (1,NULL)
ON DUPLICATE KEY UPDATE id=ps_scales.id;

CREATE TABLE IF NOT EXISTS ps_weight_sessions (
 id CHAR(36) PRIMARY KEY,
 product_id CHAR(3) NOT NULL,
 owner_hash CHAR(64) NOT NULL,
 state VARCHAR(32) NOT NULL,
 message VARCHAR(255) NOT NULL,
 revision INT UNSIGNED NOT NULL DEFAULT 0,
 quantity INT NULL,
 profile_snapshot JSON NOT NULL,
 evidence JSON NOT NULL,
 created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 expires_at TIMESTAMP(3) NOT NULL,
 confirmed_at TIMESTAMP(3) NULL,
 FOREIGN KEY (product_id) REFERENCES ps_products(id),
 CHECK (quantity IS NULL OR quantity > 0),
 CHECK (state IN ('esperando_referencia','retirando','listo_para_confirmar','requiere_revision','confirmado','cancelado'))
) ENGINE=InnoDB;
