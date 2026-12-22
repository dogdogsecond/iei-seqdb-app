FROM nginx:1.27-alpine

RUN adduser -D -u 1000 appuser

WORKDIR /app

COPY nginx.conf /app/nginx.conf
COPY start-script.sh /app/start-script.sh
COPY app.js index.html styles.css review-center.js review-center.css sql-wasm.js sql-wasm.wasm sql.js-LICENSE empty.sqlite /app/web/

RUN chmod +x /app/start-script.sh \
    && chown -R appuser:appuser /app

RUN mkdir -p /data && chown appuser:appuser /data

USER appuser

EXPOSE 8080

CMD ["/app/start-script.sh"]
