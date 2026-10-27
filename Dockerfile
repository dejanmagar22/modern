# Modern Optical Production Dockerfile
FROM node:22-alpine

# Set working directory
WORKDIR /app

# Set production environment
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080

# Copy application files
COPY package.json ./
COPY server.js ./
COPY supabase_config.js ./
COPY portal.html ./
COPY portal.js ./
COPY index.html ./
COPY assets ./assets

# Ensure data directory exists and set permissions
RUN mkdir -p data && chown -R node:node /app

# Switch to non-root user for security
USER node

# Expose server port
EXPOSE 8080

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:8080/api/health || exit 1

# Start server
CMD ["node", "server.js"]
