import type { Express, Request, Response } from 'express';
import { createApiApp } from '../server/apiApp.js';

let cachedApp: Express | null = null;

function getApp(): Express {
  if (!cachedApp) {
    cachedApp = createApiApp();
  }
  return cachedApp;
}

export default function handler(req: Request, res: Response): void {
  try {
    const app = getApp();
    app(req, res);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Server initialization error.';
    if (!res.headersSent) {
      res.status(500).json({ error: message });
    }
  }
}
