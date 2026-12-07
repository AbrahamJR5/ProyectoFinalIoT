#!/bin/zsh
set -eu
cd "${0:A:h}"
# No crea ni reemplaza usuarios de la ESP32. Usa el archivo de contraseñas existente.
read 'password_file?Ruta absoluta del archivo de contraseñas que YA usa Mosquitto: '
[[ "$password_file" = /* && -f "$password_file" ]] || { print 'La ruta debe ser absoluta y existir.'; exit 1; }
[[ ! -f mosquitto.final.conf ]] || { print 'mosquitto.final.conf ya existe. Revísalo antes de volver a generarlo.'; exit 1; }
umask 077
cat > mosquitto.final.conf <<EOF
listener 1883 0.0.0.0
protocol mqtt
allow_anonymous false
password_file $password_file
persistence false
log_type error
log_type warning
log_type notice
EOF
print 'Creado mosquitto.final.conf. Conserva el broker actual hasta seguir los pasos de la guía.'
