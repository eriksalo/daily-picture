// Daily image generation Lambda — Gemini 3 Flash picks the event, Flash Lite Image draws it
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { GoogleGenAI } from '@google/genai';
import { Jimp } from 'jimp';
import { getEventSelectionPrompt, getImageGenerationPrompt, monthName } from './prompts.js';

const IMAGE_MODEL = 'gemini-3.1-flash-lite-image';

const s3 = new S3Client();
const lambdaClient = new LambdaClient();

export const handler = async (event?: APIGatewayProxyEventV2): Promise<void | APIGatewayProxyResultV2> => {
  const bucketName = process.env.DAILY_PICTURE_IMAGES_BUCKET_NAME!;
  const isApiCall = event?.requestContext?.http !== undefined;
  const isAsyncTrigger = (event as any)?._async === true;

  // Fire-and-forget: API Gateway has a 30s integration cap, but generation
  // takes 30-60s. When invoked synchronously via HTTP API, re-invoke self
  // asynchronously and return 202 immediately. The frontend reloads to
  // pick up the new image once generation finishes.
  if (isApiCall && !isAsyncTrigger) {
    const payload: Record<string, unknown> = { _async: true };
    if (event?.body) {
      try {
        Object.assign(payload, JSON.parse(event.body));
      } catch { /* ignore parse errors */ }
    }
    await lambdaClient.send(new InvokeCommand({
      FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME!,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify(payload)),
    }));
    return {
      statusCode: 202,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Generation started; reload in ~60s' }),
    };
  }

  const ai = new GoogleGenAI({ apiKey: process.env.GOOGLE_API_KEY });

  const today = new Date();
  const dateStr = today.toISOString().split('T')[0]!;
  const month = today.getUTCMonth() + 1;
  const day = today.getUTCDate();

  // Style comes from the async-trigger payload (re-invoke) or, for direct
  // sync invokes (e.g. ampx test), from the request body.
  let style = 'art_deco';
  const triggerStyle = (event as any)?.style;
  if (isAsyncTrigger && typeof triggerStyle === 'string') {
    style = triggerStyle;
  } else if (isApiCall && event?.body) {
    try {
      const body = JSON.parse(event.body);
      if (body.style) style = body.style;
    } catch { /* ignore parse errors */ }
  }

  console.log(`Generating daily image for ${dateStr} (style: ${style})`);

  try {
    // Step 1: Ask Gemini 3 Flash to select a historical event
    const eventResponse = await ai.models.generateContent({
      model: 'gemini-3-flash-preview',
      contents: getEventSelectionPrompt(month, day),
      config: {
        temperature: 0.9,
        maxOutputTokens: 500,
        thinkingConfig: { thinkingBudget: 0 },
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            year: { type: 'INTEGER' },
            title: { type: 'STRING' },
            description: { type: 'STRING' },
            image_prompt: { type: 'STRING' },
          },
          required: ['year', 'title', 'description', 'image_prompt'],
        },
      },
    });

    // Extract text from response parts, skipping any thinking parts
    const outputParts = eventResponse.candidates?.[0]?.content?.parts ?? [];
    console.log('Response parts:', JSON.stringify(outputParts.map((p: any) => ({ hasText: !!p.text, thought: p.thought, len: p.text?.length }))));
    const eventText = outputParts
      .filter((p: any) => p.text && !p.thought)
      .map((p: any) => p.text)
      .join('');
    console.log('Gemini event response:', eventText);

    let historicalEvent: { year: number; title: string; description: string; image_prompt: string };
    try {
      historicalEvent = JSON.parse(eventText);
    } catch (parseErr) {
      console.error('JSON parse failed. Raw text (first 200 chars):', eventText.substring(0, 200));
      console.error('All parts text:', outputParts.map((p: any) => p.text?.substring(0, 100)));
      throw parseErr;
    }


    // Step 2: The day's one render - grayscale, for the M5Paper e-ink frame,
    // which is the only display on this site (native 16:9).
    const dateLabel = `${monthName(month)} ${day}`;
    const imagePrompt = getImageGenerationPrompt(historicalEvent.image_prompt, style, dateLabel, historicalEvent.title);
    const imageResponse = await ai.models.generateContent({
      model: IMAGE_MODEL,
      contents: imagePrompt,
      config: {
        responseModalities: ['IMAGE'],
        imageConfig: {
          aspectRatio: '16:9',
        },
      },
    });

    // Extract base64 image from response
    const parts = imageResponse.candidates?.[0]?.content?.parts ?? [];
    const imagePart = parts.find((p: any) => p.inlineData?.mimeType?.startsWith('image/'));
    if (!imagePart?.inlineData?.data) throw new Error('Gemini returned no image data');

    const imageBuffer = Buffer.from(imagePart.inlineData.data, 'base64');
    console.log(`Gemini image: ${imageBuffer.length} bytes (${imagePart.inlineData.mimeType})`);

    // Step 3: Resize to 960x540 (device resolution) using jimp
    const image = await Jimp.read(imageBuffer);
    image.cover({ w: 960, h: 540 });
    const jpegBuffer = await image.getBuffer('image/jpeg', { quality: 85 });
    console.log(`Resized to 960x540 JPEG: ${jpegBuffer.length} bytes`);

    // Upload device image (960x540 JPEG)
    const imageKey = `images/${dateStr}/image.jpg`;
    await s3.send(new PutObjectCommand({
      Bucket: bucketName,
      Key: imageKey,
      Body: jpegBuffer,
      ContentType: 'image/jpeg',
      CacheControl: 'public, max-age=86400',
    }));
    console.log(`Uploaded: ${imageKey}`);

    // Upload metadata
    const metadata = {
      date: dateStr,
      year: historicalEvent.year,
      title: historicalEvent.title,
      description: historicalEvent.description,
      style,
      generated_at: new Date().toISOString(),
    };

    await s3.send(new PutObjectCommand({
      Bucket: bucketName,
      Key: `images/${dateStr}/metadata.json`,
      Body: JSON.stringify(metadata, null, 2),
      ContentType: 'application/json',
      CacheControl: 'public, max-age=86400',
    }));

    console.log(`Done: ${historicalEvent.title} (${historicalEvent.year})`);

    if (isApiCall) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'Image generated successfully',
          date: dateStr,
          title: historicalEvent.title,
          year: historicalEvent.year,
        }),
      };
    }
  } catch (err) {
    console.error('Generation failed:', err);
    if (isApiCall) {
      return {
        statusCode: 500,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: String(err) }),
      };
    }
    throw err;
  }
};
