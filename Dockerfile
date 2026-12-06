FROM python:3.12-slim
WORKDIR /app
COPY server.py .
COPY public ./public
RUN useradd --system --create-home resumeboard && mkdir /app/data && chown resumeboard /app/data
USER resumeboard
ENV PORT=8000 RESUMEBOARD_DB=/app/data/resumeboard.sqlite3
EXPOSE 8000
CMD ["python", "server.py"]
