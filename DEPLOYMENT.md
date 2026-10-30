# Modern Optical — Production Deployment Guide

This application can be deployed with zero dependencies on Node.js 22+ (using local SQLite storage or Supabase Cloud).

---

## Architecture Overview

- **Frontend**: Luxury eyewear portal (`index.html`) + Staff Clinical CRM (`portal.html`, `portal.js`)
- **Backend**: Node.js zero-dependency HTTP server (`server.js`) with security headers, dual-factor rate limiting, and graceful shutdown
- **Database**:
  - **Supabase Cloud**: Customer records, prescription history, staff accounts (`app_users`), and sessions (`app_sessions`). Enables full persistence across ephemeral container restarts (e.g. Render free plan).
  - **Local SQLite (`./data/optical.db`)**: Used automatically when Supabase environment variables are omitted.
- **Monitoring**: Built-in `/api/health` healthcheck endpoint

---

## Critical Security Setup (Before Deploying)

1. **Supabase Row Level Security**:
   Run `supabase_schema.sql` in your Supabase SQL Editor.
   Ensure all tables (`customers`, `prescriptions`, `app_users`, `app_sessions`) have Row Level Security enabled with **no public policies**.
2. **Supabase Service Key**:
   In your host's environment settings, set `SUPABASE_KEY` to the **secret / service_role** key (`sb_secret_...`), **never** a publishable key (`sb_publishable_...`). The backend uses this secret key to perform authorized operations while public anonymous requests are completely blocked by RLS.
3. **Owner Account Environment Variables**:
   Set `INITIAL_OWNER_USERNAME` (e.g. `owner`) and `INITIAL_OWNER_PASSWORD` (12+ characters). On the first run, the server will bootstrap the owner account.
4. **Proxy Trust**:
   Set `TRUST_PROXY=1` when deploying behind a reverse proxy (Render, Cloudflare, Nginx) so client IP rate limiting functions properly.

---

## Option 1: 1-Click Cloud Deployment via Render (Recommended — Free & Easy)

1. Create an account on [Render.com](https://render.com).
2. Push your project to GitHub:
   ```bash
   git remote add origin https://github.com/<your-username>/modern-optical.git
   git branch -M main
   git push -u origin main
   ```
3. In Render Dashboard:
   - Click **New +** -> **Web Service**.
   - Connect your GitHub repository.
   - Render automatically detects `render.yaml` or you can manually configure:
     - **Runtime**: `Node`
     - **Build Command**: Leave empty or `echo "Build complete"`
     - **Start Command**: `node server.js`
     - **Health Check Path**: `/api/health`
4. In Render **Environment Variables**, set:
   - `NODE_ENV` = `production`
   - `TRUST_PROXY` = `1`
   - `SUPABASE_URL` = `https://<your-project-id>.supabase.co`
   - `SUPABASE_KEY` = `<your-supabase-secret-key>`
   - `INITIAL_OWNER_USERNAME` = `owner`
   - `INITIAL_OWNER_PASSWORD` = `<your-strong-owner-password>`
5. Click **Deploy**. Render will provision a free SSL certificate (`https://your-app.onrender.com`) and provide continuous deployments on git push.

---

## Option 2: Railway.app (Cloud Containers)

1. Go to [Railway.app](https://railway.app).
2. Click **New Project** -> **Deploy from GitHub repo**.
3. Railway will build using the included `Dockerfile`.
4. In **Variables**, add:
   - `NODE_ENV` = `production`
   - `TRUST_PROXY` = `1`
   - `SUPABASE_URL` = `https://<your-project-id>.supabase.co`
   - `SUPABASE_KEY` = `<your-supabase-secret-key>`
   - `INITIAL_OWNER_USERNAME` = `owner`
   - `INITIAL_OWNER_PASSWORD` = `<your-strong-owner-password>`
5. Generate a public domain in Settings -> Networking.

---

## Option 3: VPS / Ubuntu Server (DigitalOcean, AWS EC2, or Linode)

### Using Docker Compose:
```bash
# Clone the repository
git clone <your-repo-url> modern_optical
cd modern_optical

# Create .env from example with your production values
cp .env.example .env
nano .env

# Start the production container in the background
docker compose up -d --build
```

### Or using PM2 (Process Manager):
```bash
# Install PM2 globally
npm install -g pm2

# Start server with production environment
NODE_ENV=production pm2 start server.js --name "modern-optical"

# Ensure server starts automatically after reboot
pm2 startup
pm2 save
```

### Nginx Reverse Proxy with Free SSL (Let's Encrypt):
```nginx
server {
    server_name yourdomain.com www.yourdomain.com;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```
Obtain SSL certificate with Certbot:
```bash
sudo certbot --nginx -d yourdomain.com -d www.yourdomain.com
```

---

## Verification & Health Check

After deploying, verify the deployment:
- Main Website: `https://yourdomain.com`
- Staff Portal: `https://yourdomain.com/portal.html`
- Health Check: `https://yourdomain.com/api/health` (should return HTTP 200 with `status: "ok"`)
