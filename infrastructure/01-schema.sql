-- Ejecutar con una cuenta administradora. No cambia cantidades existentes.
CREATE DATABASE IF NOT EXISTS picksense CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE picksense;
CREATE TABLE IF NOT EXISTS ps_products (
 id CHAR(3) PRIMARY KEY,
 nombre VARCHAR(50) NOT NULL,
 fila ENUM('superior','inferior') NOT NULL,
 ubicacion VARCHAR(50) NOT NULL,
 gpio TINYINT UNSIGNED NOT NULL,
 led TINYINT UNSIGNED NOT NULL,
 cantidad INT NOT NULL CHECK (cantidad >= 0),
 descuento INT NOT NULL CHECK (descuento >= 0),
 imagen VARCHAR(80) NOT NULL
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS ps_movements (
 sequence_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
 request_id CHAR(36) NOT NULL UNIQUE,
 product_id CHAR(3) NOT NULL,
 cantidad INT NOT NULL CHECK (cantidad > 0),
 modo ENUM('manual','predeterminado') NOT NULL,
 restante INT NOT NULL CHECK (restante >= 0),
 created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 FOREIGN KEY (product_id) REFERENCES ps_products(id)
) ENGINE=InnoDB;
-- Solo inserta productos ausentes: repetir este archivo no restaura existencias.
INSERT INTO ps_products (id,nombre,fila,ubicacion,gpio,led,cantidad,descuento,imagen) VALUES
 ('C06','Adaptadores','superior','Superior derecha',9,6,15,0,'adaptadores.jpg'),
 ('C05','Conectores','superior','Superior central',8,5,10,0,'conectores.jpg'),
 ('C04','Cables','superior','Superior izquierda',7,4,8,0,'cables.jpg'),
 ('C03','Rondanas','inferior','Inferior derecha',6,3,100,0,'rondanas.jpg'),
 ('C02','Tuercas','inferior','Inferior central',5,2,200,0,'tuercas.jpg'),
 ('C01','Tornillos','inferior','Inferior izquierda',4,1,200,0,'tornillos.jpg')
ON DUPLICATE KEY UPDATE id=ps_products.id;
