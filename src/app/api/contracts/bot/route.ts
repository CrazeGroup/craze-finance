import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import prisma from '@/lib/prisma';
import { aiConfigured, AI_NOT_CONFIGURED, generateText } from '@/lib/ai';

export const maxDuration = 60; // Allow 60s for OpenAI

export async function POST(req: Request) {
  try {
    const cookieStore = await cookies();
    const companyId = cookieStore.get('craze_selected_company')?.value || 'CRAZE';
    
    const { message } = await req.json();

    if (!message) {
      return NextResponse.json({ error: 'Message is required' }, { status: 400 });
    }

    if (!aiConfigured()) {
      return NextResponse.json({ error: AI_NOT_CONFIGURED }, { status: 500 });
    }

    const whereClause = companyId === 'ALL' ? {} : { companyId };
    
    // Fetch all contracts for this company to provide context
    const policies = await prisma.customerContract.findMany({
      where: whereClause,
    });

    if (policies.length === 0) {
      return NextResponse.json({ 
        reply: "You have no contract registered for this company, so I cannot look up anything." 
      });
    }

    // Build Context
    const parts: any[] = [];
    let contextText = `You are an assistant specialised in the contracts of the company ${policies.length > 0 ? policies[0].companyId : 'CRAZE'}.
Attached are the PDF documents of this company's active contracts, together with their basic data.
Use this information to answer the user's question. Answer in the language of the user's question.

BASIC DATA OF THE CONTRACTS:
`;

    let index = 0;
    for (const policy of policies) {
      let attachmentsList: string[] = [];
      
      let parsedAttachments: any[] = [];
      if (policy.attachments && typeof policy.attachments === 'string') {
        try { parsedAttachments = JSON.parse(policy.attachments); } catch(e){}
      } else if (Array.isArray(policy.attachments)) {
        parsedAttachments = policy.attachments;
      }

      parsedAttachments.forEach(att => attachmentsList.push(att.fileName));

      contextText += `\n--- CONTRATO ${index + 1} ---
Cliente: ${policy.clientName}
Name: ${policy.description}
Valid from: ${policy.startDate.toLocaleDateString('en-GB')} to ${policy.endDate.toLocaleDateString('en-GB')}
Attached files: ${attachmentsList.length > 0 ? attachmentsList.join(', ') : 'NO DOCUMENTS ATTACHED'}
`;
      
      // Attach new main fileUrl
      if (policy.fileUrl && policy.fileName?.toLowerCase().endsWith('.pdf')) {
        try {
          const fileRes = await fetch(policy.fileUrl);
          if (fileRes.ok) {
            const arrayBuffer = await fileRes.arrayBuffer();
            const base64 = Buffer.from(arrayBuffer).toString('base64');
            parts.push({ inlineData: { data: base64, mimeType: 'application/pdf' } });
          }
        } catch (e) {
          console.error('Error fetching fileUrl:', policy.fileUrl, e);
        }
      }

      // Attach all new attachments
      for (const att of parsedAttachments) {
        if (att.fileName?.toLowerCase().endsWith('.pdf')) {
          const base64Data = att.fileData || att.fileBase64;
          if (base64Data) {
            parts.push({
              inlineData: {
                data: base64Data.split(',')[1] || base64Data,
                mimeType: 'application/pdf'
              }
            });
          } else if (att.fileUrl) {
            try {
              const fileRes = await fetch(att.fileUrl);
              if (fileRes.ok) {
                const arrayBuffer = await fileRes.arrayBuffer();
                const base64 = Buffer.from(arrayBuffer).toString('base64');
                parts.push({ inlineData: { data: base64, mimeType: 'application/pdf' } });
              }
            } catch (e) {
              console.error('Error fetching fileUrl:', att.fileUrl, e);
            }
          }
        }
      }
      
      index++;
    }

    contextText += `\nUSER QUESTION: ${message}`;
    
    // The prompt text goes first
    parts.unshift(contextText);

    const reply = await generateText(parts);

    return NextResponse.json({ reply });

  } catch (error: any) {
    console.error('Error in Contract Bot:', error);
    return NextResponse.json({ error: error.message || 'Internal error of the contracts bot' }, { status: 500 });
  }
}
