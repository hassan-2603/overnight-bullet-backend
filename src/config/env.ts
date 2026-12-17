import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '../.env') });
dotenv.config();

export const env = {
  PORT: Number(process.env.PORT || 4000),
  NODE_ENV: process.env.NODE_ENV || 'development',
  DATABASE_URL: process.env.DATABASE_URL || '',
  JWT_SECRET: process.env.JWT_SECRET || 'overnight-bullet-dev-jwt-secret-change-in-prod',
  CREDENTIAL_ENCRYPTION_KEY: process.env.CREDENTIAL_ENCRYPTION_KEY || '',
  ZEBU_REST_BASE_URL: process.env.ZEBU_REST_BASE_URL || 'https://go.mynt.in/NorenWClientTP',
  ZEBU_WS_URL: process.env.ZEBU_WS_URL || 'wss://go.mynt.in/NorenWSTP/',
  ZEBU_PROXY_URL:
    process.env.ZEBU_HTTPS_PROXY ||
    process.env.ZEBU_HTTP_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    '',
  REPORT_HTML_PATH:
    process.env.REPORT_HTML_PATH ||
    path.resolve(process.cwd(), '../Strategy_Report.html'),
  CORS_ORIGIN: process.env.CORS_ORIGIN || 'http://localhost:5173',
  TTS_DATABASE_URL: process.env.TTS_DATABASE_URL || '',
  TTS_TOKEN_ENCRYPTION_KEY: process.env.TTS_TOKEN_ENCRYPTION_KEY || '',
  TTS_SHARED_CLIENT_ID: process.env.TTS_SHARED_CLIENT_ID || '',
};
