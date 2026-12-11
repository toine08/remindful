#!/bin/sh
# Runs inside the backup container: one pg_dump a day, keeps the 14 newest.
while true; do
  pg_dump -h db -U remindful -Fc remindful > "/backups/remindful-$(date +%F).dump"
  ls -1t /backups/*.dump | tail -n +15 | xargs -r rm -f
  sleep 86400
done
