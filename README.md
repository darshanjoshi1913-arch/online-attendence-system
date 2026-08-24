# Dr. Vithalrao Vikhe Patil College of Engineering Attendance System

A responsive online attendance management system built for a college environment. It supports three access levels:

- Admin
- Principal
- Staff

## Advanced features

- Role-based login for admin, principal, and staff
- Department-wise student attendance overview
- Real-time dashboard metrics and charts
- Student registration and registry management
- Bulk CSV import for student records
- Attendance alert notifications for absent students
- PDF attendance report downloads
- Optional email alerts via SMTP
- Google Cloud SQL/PostgreSQL-ready configuration

## Account creation

Create a new account from the login page by choosing the Sign Up option. The first account becomes an admin automatically, and the rest can be created with the desired role.

## Run locally

1. Install dependencies:
   npm install
2. Start the app:
   npm start
3. Open http://localhost:3000

## Public deployment setup

This project is ready for a public web host. The easiest path is Render because it supports a Node app and PostgreSQL database with a simple config file.

### Option 1: Render (recommended)

1. Push this project to GitHub.
2. Create a new Render Web Service and connect the repository.
3. Render will detect the `render.yaml` file and create the web app + PostgreSQL database automatically.
4. Set the following values in the Render dashboard if you want to override defaults:
   - NODE_ENV=production
   - DB_TYPE=postgres
   - SESSION_SECRET=<strong-random-secret>
5. Deploy the service.

### Option 2: Docker / any Node host

Build and run with Docker:

```bash
docker build -t vvp-college-attendance .
docker run -p 10000:10000 --env-file .env vvp-college-attendance
```

### Production environment variables

Set the following variables in a `.env` file or your hosting platform:

- PORT=10000
- HOST=0.0.0.0
- NODE_ENV=production
- SESSION_SECRET=change-this-to-a-long-random-secret
- DB_TYPE=postgres
- DATABASE_URL=postgres://user:password@host:5432/database

Optional Google Cloud SQL / PostgreSQL settings:

- GOOGLE_CLOUD_SQL_HOST=your-host
- GOOGLE_CLOUD_SQL_PORT=5432
- GOOGLE_CLOUD_SQL_DATABASE=college_attendance
- GOOGLE_CLOUD_SQL_USER=college_user
- GOOGLE_CLOUD_SQL_PASSWORD=your_password

Optional email notification configuration:

- SMTP_HOST=smtp.gmail.com
- SMTP_PORT=587
- SMTP_USER=you@example.com
- SMTP_PASS=app-password
- SMTP_FROM=you@example.com
- NOTIFICATION_EMAIL=admin@vvpcoe.edu

The app defaults to SQLite for local development and switches to PostgreSQL automatically when a production database is configured.
