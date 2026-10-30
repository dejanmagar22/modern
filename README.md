# Modern Optical

Boutique Eyewear & Clinical Refraction Atelier in Kathmandu, Nepal.

This repository contains the official luxury eyewear storefront (`index.html`) alongside the private clinical staff CRM and electronic prescription record portal (`portal.html`, `portal.js`, `server.js`).

Built with **zero npm dependencies** using Node.js 22+ built-ins (`node:http`, `node:crypto`, `node:sqlite`).

---

## Architecture Overview

- **Public Website (`index.html`)**: High-aesthetic luxury eyewear portal featuring frame galleries, WhatsApp concierge integration, and atelier policies.
- **Staff CRM (`portal.html`, `portal.js`)**: Secure clinical CRM for managing patient records, refraction history (OD/OS SPH, CYL, AXIS, ADD, BCVA, PD), printable prescription slips, single patient export, and full ledger backups.
- **Backend Server (`server.js`)**: Lightweight, hardened HTTP REST server with session authentication (SHA-256 hashed sessions), rate limiting, strict parameter validation, and CSV formula injection defenses.
- **Database Support**:
  - **Supabase Cloud (PostgreSQL)**: Persists customer records, clinical prescriptions, staff accounts (`app_users`), and active sessions (`app_sessions`). Ideal for stateless cloud containers (Render free plan, Railway).
  - **Local SQLite (`./data/optical.db`)**: Automatically used as fallback when Supabase credentials are not provided.

---

## Getting Started

### Prerequisites

- **Node.js**: version `22.5.0` or higher (tested on Node 22 & 24).
- No package installations required (`package.json` has zero external dependencies).

### 1. Environment Setup

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Configure your environment variables:

```ini
PORT=8080
HOST=127.0.0.1
NODE_ENV=development
TRUST_PROXY=0

# If using Supabase Cloud (optional):
SUPABASE_URL=https://<your-project-id>.supabase.co
SUPABASE_KEY=sb_secret_your_service_role_secret_key_here

# Initial Owner Account Setup:
INITIAL_OWNER_USERNAME=owner
INITIAL_OWNER_PASSWORD=your_secure_password_12_chars_or_more
```

> **Security Notice**: Always use a **secret** Supabase key (`sb_secret_...`) on the server so that Row Level Security (RLS) can completely block unauthenticated public access to patient medical data.

### 2. Database Schema (Supabase)

If deploying with Supabase, run `supabase_schema.sql` once in the **Supabase SQL Editor**. This creates the `customers`, `prescriptions`, `app_users`, and `app_sessions` tables and enables Row Level Security without open public policies.

### 3. Running the Server

Start in development mode:
```bash
node --watch server.js
```

Or standard start:
```bash
node server.js
```

Then visit:
- **Main Storefront**: `http://localhost:8080/`
- **Staff Portal**: `http://localhost:8080/portal.html`
- **System Health**: `http://localhost:8080/api/health`

### 4. First Login & Account Setup

When starting with an empty database, the server checks `INITIAL_OWNER_PASSWORD`. If provided (12+ characters), it automatically creates the owner account. Log in at `/portal.html` using those credentials. Once signed in, owners can manage staff accounts from the **Staff Accounts** panel.

---

## Running Automated Tests

Run the built-in test suite (unit and integration tests):

```bash
node --test
```

Tests cover:
- Parameter validation for SPH, CYL, AXIS, ADD, and BCVA
- Patient input cleaning and edge-case handling
- Spreadsheet formula injection sanitization (`csvCell`)
- Persistent customer identifier formatting (`MO-YYYY-XXXX`)
- Prescription chronological ordering comparator
- In-process HTTP routing, health checks, and 401 authentication guards
- Malformed Host header handling resilience (preventing unhandled URL crashes)

---

## Deployment

Refer to [DEPLOYMENT.md](./DEPLOYMENT.md) for deployment instructions for Render, Railway, Docker, or Ubuntu/VPS.
