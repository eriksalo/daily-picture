import { defineFunction } from '@aws-amplify/backend';

// No AI and no API key: the day's picture is a public-domain painting fetched
// from Wikimedia Commons.
export const generateDailyPainting = defineFunction({
  name: 'generate-daily-painting',
  entry: './handler.ts',
  schedule: ['0 10 * * ? *'],
  timeoutSeconds: 120,
  memoryMB: 1024,
  runtime: 20,
});
