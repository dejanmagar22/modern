# Modern Optical — Production Deployment Guide

This application is industry-ready and can be deployed with zero dependencies (Node.js 22+ with native `node:sqlite` or Supabase Cloud).

---

## Architecture Overview

- **Frontend**: High-aesthetic luxury eyewear portal (`index.html`) + Staff Clinical CRM (`portal.html`, `portal.js`)
- **Backend**: Node.js zero-dependency HTTP server (`server.js`) with security headers, rate limiting, and graceful shutdown
- **Database**: Hybrid architecture
  - **Supabase Cloud**: Customer records and prescription history
  - **Local SQLite / Persistent Storage**: Staff user accounts and active sessions
- **Monitoring**: Built-in `/api/health` healthcheck endpoint

---

## Option 1: 1-Click Cloud Deployment via Render (Recommended — Free & Easy)

1. Create a free account on [Render.com](https://render.com).
2. Push your project to GitHub:
   ```bash
   git remote add origin https://github.com/<your-username>/modern-optical.git
   git branch -M main
   git push -u origin main
   ```
3. In Render Dashboard:
   - Click **New +** -> **Web Service**.
   - Connect your GitHub repository.
   - Render automatically detects `render.yaml` or you can select:
     - **Runtime**: `Node`
     - **Build Command**: `npm install` (or leave empty)
     - **Start Command**: `node server.js`
     - **Health Check Path**: `/api/health`
4. Set Environment Variables in Render:
   - `NODE_ENV` = `production`
   - `SUPABASE_URL` = `https://xmfpjhostlaiccueyicq.supabase.co`
   - `SUPABASE_KEY` = `<your-supabase-publishable-key>`
5. Click **Deploy**. Render will issue a free SSL certificate (`https://your-app.onrender.com`) and provide automatic deployments whenever you git push!

---

## Option 2: Railway.app (Fast Cloud Containers)

1. Go to [Railway.app](https://railway.app).
2. Click **New Project** -> **Deploy from GitHub repo**.
3. Railway will build using the included `Dockerfile`.
4. Add a volume mounted at `/app/data` to persist local staff accounts if desired.
5. In **Variables**, add:
   - `NODE_ENV` = `production`
   - `SUPABASE_URL` = `https://xmfpjhostlaiccueyicq.supabase.co`
   - `SUPABASE_KEY` = `<your-supabase-publishable-key>`
6. Generate a public domain in Settings -> Networking.

---

## Option 3: VPS / Ubuntu Server (DigitalOcean, AWS EC2, or Linode)

### Using Docker Compose:
```bash
# Clone the repository
git clone <your-repo-url> modern_optical
cd modern_optical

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
- Health Check: `https://yourdomain.com/api/health` (should return HTTP 200 with JSON status)
