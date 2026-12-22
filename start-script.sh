#!/bin/sh
set -e
exec nginx -g 'daemon off;' -c /app/nginx.conf
