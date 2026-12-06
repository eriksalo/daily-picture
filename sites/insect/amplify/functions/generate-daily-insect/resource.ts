import { defineFunction, secret } from '@aws-amplify/backend';

export const generateDailyInsect = defineFunction({
  name: 'generate-daily-insect',
  entry: './handler.ts',
  // Daily generation stopped 2026-12-06 (only dog and nerd still generate).
  // Restore to resume: schedule: ['0 10 * * ? *'],
  timeoutSeconds: 120,
  memoryMB: 1024,
  runtime: 20,
  environment: {
    GOOGLE_API_KEY: secret('GOOGLE_API_KEY'),
  },
});
