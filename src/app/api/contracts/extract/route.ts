import { NextResponse } from 'next/server';
import { aiConfigured, AI_NOT_CONFIGURED, generateText } from '@/lib/ai';

export const dynamic = 'force-dynamic';
export const maxDuration = 60; // Allow more time for PDF processing

export async function POST(req: Request) {
  try {
    if (!aiConfigured()) {
      return NextResponse.json({ error: AI_NOT_CONFIGURED }, { status: 500 });
    }

    const { attachments } = await req.json();

    if (!attachments || !Array.isArray(attachments) || attachments.length === 0) {
      return NextResponse.json({ error: 'No valid files found.' }, { status: 400 });
    }

    const prompt = `
Extract the following information from this customer contract and its attached annexes:
1. The name of the customer or contracting company (clientName).
2. A short description or name of the contract, in English (e.g. "Service agreement").
3. The start date of the contract in YYYY-MM-DD format.
4. The end or expiry date of the contract in YYYY-MM-DD format.

Return ONLY a valid JSON object with exactly this structure and nothing else:
{
  "clientName": "string",
  "description": "string",
  "startDate": "YYYY-MM-DD",
  "endDate": "YYYY-MM-DD"
}
If a date does not appear, try to infer it or leave it blank.
`;

    const parts: any[] = [prompt];
    
    for (const att of attachments) {
      if (att.fileName?.toLowerCase().endsWith('.pdf')) {
        let base64Data = "";
        if (att.fileData) {
          base64Data = att.fileData.split(',')[1] || att.fileData;
        } else if (att.fileUrl) {
          const fileRes = await fetch(att.fileUrl);
          const arrayBuffer = await fileRes.arrayBuffer();
          base64Data = Buffer.from(arrayBuffer).toString('base64');
        } else if (att.fileBase64) {
          base64Data = att.fileBase64.split(',')[1] || att.fileBase64;
        } else {
          continue;
        }

        parts.push({
          inlineData: {
            data: base64Data,
            mimeType: 'application/pdf'
          }
        });
      }
    }

    let responseText = await generateText(parts, { json: true });
    // Clean up potential markdown formatting
    responseText = responseText.replace(/```json/g, '').replace(/```/g, '').trim();
    responseText = responseText.match(/\{[\s\S]*\}/)?.[0] ?? responseText;
    
    const parsedData = JSON.parse(responseText);
    
    return NextResponse.json(parsedData);
  } catch (error: any) {
    console.error('Error extracting data from the PDF:', error);
    return NextResponse.json({ error: error.message || 'Error processing the PDF' }, { status: 500 });
  }
}
