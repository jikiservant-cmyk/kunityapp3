import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

// Initialize a Supabase client with the service role key to bypass RLS for webhook posting.
function getSupabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://localhost:54321', // Dummy fallback for build phase
    process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-key'
  );
}

export async function POST(req: Request) {
  try {
    const rawBody = await req.text();
    let body;

    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    // NaJiki webhook payload
    const { reference, status, amount, externalEntityId, paymentType, metadata } = body;

    if (!reference && !externalEntityId) {
      return NextResponse.json({ error: 'Missing reference or externalEntityId' }, { status: 400 });
    }

    const isSuccess = status === 'success' || status === 'successful';
    const supabaseAdmin = getSupabaseAdmin();
    
    // Update payment request if reference is there
    let paymentData = null;
    if (reference) {
      const { data, error: paymentError } = await supabaseAdmin.schema('kuntiy')
        .from('payment_requests')
        .update({ status: isSuccess ? 'success' : status === 'failed' ? 'failed' : 'pending' })
        .eq('transaction_reference', reference)
        .select('member_id, organization_id');

      if (paymentError) {
        console.error('Error processing najiki webhook:', paymentError);
        return NextResponse.json({ error: paymentError.message }, { status: 500 });
      }
      paymentData = data;
    }

    // If payment is successful and it's an activation payment, activate the user's accounts
    if (isSuccess && ((paymentType === 'account_activation') || (reference && reference.startsWith('PAY-ACT-')))) {
      const memberIdToActivate = externalEntityId || (paymentData && paymentData.length > 0 ? paymentData[0].member_id : null);
      
      if (memberIdToActivate) {
        // First activate the member_savings record
        await supabaseAdmin.schema('kuntiy')
          .from('member_savings')
          .update({ status: 'active' })
          .eq('member_id', memberIdToActivate);

        // Then activate the corresponding accounts
        await supabaseAdmin.schema('kuntiy')
          .from('accounts')
          .update({ is_active: true })
          .eq('member_id', memberIdToActivate);
      }
    } else if (isSuccess && paymentType === 'deposit') {
      const memberId = externalEntityId || (paymentData && paymentData.length > 0 ? paymentData[0].member_id : null);
      const orgId = paymentData && paymentData.length > 0 ? paymentData[0].organization_id : null;
      
      if (memberId && orgId && amount > 0) {
        // Find the main active wallet account
        const { data: accounts } = await supabaseAdmin.schema('kuntiy')
          .from('accounts')
          .select('*')
          .eq('member_id', memberId)
          .eq('organization_id', orgId)
          .eq('is_active', true)
          .order('account_category', { ascending: true }) // 'asset' is sorted before others usually, or we can just pick the first one
          .limit(1);

        if (accounts && accounts.length > 0) {
          const wallet = accounts[0];
          
          // Double-check we haven't already processed this (idempotency could be handled here or upstream)
          // Create the journal entry
          const { data: entry } = await supabaseAdmin.schema('kuntiy').from('journal_entries').insert({
            organization_id: orgId,
            description: `NaJiki Payment Deposit: ${reference || 'Unknown Ref'}`,
            created_by: memberId // Fallback to memberId since we don't have profile here
          }).select('id').single();

          if (entry) {
            await supabaseAdmin.schema('kuntiy').from('journal_lines').insert({
              journal_entry_id: entry.id,
              account_id: wallet.id,
              member_id: memberId,
              line_type: 'deposit',
              debit: amount
            });
            
            // Update the cached balance safely
            const newBalance = parseFloat(wallet.cached_balance || "0") + parseFloat(amount);
            await supabaseAdmin.schema('kuntiy')
              .from('accounts')
              .update({ cached_balance: newBalance })
              .eq('id', wallet.id);
          }
        }
      }
    }

    // Returns a 200 OK so NaJiki knows we received it
    return NextResponse.json({ success: true, data: paymentData });
  } catch (error: any) {
    console.error('Webhook error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
