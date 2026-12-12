import { defineStorage } from '@aws-amplify/backend';
import { generateDailyPainting } from '../functions/generate-daily-painting/resource';
import { displayApi } from '../functions/display-api/resource';

export const storage = defineStorage({
  name: 'dailyPaintingImages',
  access: (allow) => ({
    'images/*': [
      allow.resource(generateDailyPainting).to(['read', 'write', 'delete']),
      allow.resource(displayApi).to(['read']),
      allow.guest.to(['read']),
    ],
    'state/*': [
      allow.resource(generateDailyPainting).to(['read', 'write', 'delete']),
    ],
  }),
});
