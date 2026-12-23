import { inject } from 'vitest';

// Point Prisma/config at the disposable database BEFORE any app module is imported
// (they read process.env at import time). Never the default localhost:5432 URL used by
// the unit tests — that port may host a developer's real PostgreSQL.
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.CORS_ALLOWED_ORIGINS ??= '';
process.env.DATABASE_URL = inject('pgUrl');
