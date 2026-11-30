# PayWallet: FinTech Digital Wallet & Payments System
React.js + Node.js (Express) + PostgreSQL + payment gateway adapter

## Run
1. Database:  `createdb paywallet && psql paywallet -f backend/schema.sql`
2. Backend:   `cd backend && cp .env.example .env && npm install && npm start`   (port 4000)
3. Frontend:  `cd frontend && npm install && npm run dev`   (port 5173, proxies /api)

## Features
- Wallet balance and transaction history (amounts stored as integer cents)
- Two-factor authentication (TOTP, works with Google Authenticator / Authy)
- Fraud detection: rule-based scoring (large amount, burst of transfers, new recipient, new account).
  Score 30-69 = completes + alert; 70+ = payment held and alert raised.
- Payment analytics: 14-day received vs sent chart
- Atomic P2P transfers: row-level locks (SELECT ... FOR UPDATE) in one DB transaction

## Payment gateway
`backend/server.js` has a `gateway.charge()` adapter (mock). Replace it with Stripe/Razorpay/PayPal.
Never send raw card numbers to your server; use the gateway's client-side tokenization.

## Before production
HTTPS, rate limiting on /login and /transfer, helmet, httpOnly cookie for the JWT,
encrypt totp_secret at rest, email/SMS notifications, audit log, gateway webhook verification.
