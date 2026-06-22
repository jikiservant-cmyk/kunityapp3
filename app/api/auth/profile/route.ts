import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export async function POST(req: Request) {
  try {
    // Initialize a supabase client with the service role key to bypass RLS
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

    if (!supabaseUrl || !supabaseServiceKey) {
      console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
      return NextResponse.json({ error: 'Server configuration error' }, { status: 500 });
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const body = await req.json();
    const { userId, fullName, orgId, email, phone, gender, dateOfBirth, nationalId, address, nextOfKinName, nextOfKinPhone, selectedProductId, savingProducts } = body;

    if (!userId || !orgId) {
      return NextResponse.json({ error: 'Missing userId or orgId' }, { status: 400 });
    }

    // 1. Insert/Upsert into public.admin_profiles
    const { error: profileError } = await supabaseAdmin
      .schema('public')
      .from('admin_profiles')
      .upsert({ 
        id: userId,
        full_name: fullName,
        role: 'member',
        app_type: 'sacco',
        tenant_id: orgId
      }, { onConflict: 'id' });

    if (profileError) {
      console.error('API Profile Error:', profileError);
      return NextResponse.json({ error: profileError.message }, { status: 500 });
    }

    // 2. Update kuntiy.members
    const { data: member, error: memberError } = await supabaseAdmin
      .schema('kuntiy')
      .from('members')
      .update({
        profile_id: userId,
        first_name: fullName.split(' ')[0] || fullName,
        last_name: fullName.split(' ').slice(1).join(' ') || '',
        email: email,
        phone: phone,
        gender: gender,
        date_of_birth: dateOfBirth || null,
        national_id: nationalId,
        address: address,
        next_of_kin_name: nextOfKinName,
        next_of_kin_phone: nextOfKinPhone
      })
      .eq('id', userId)
      .select('id')
      .single();

    if (memberError) {
      console.error('API Member Error:', memberError);
      return NextResponse.json({ error: memberError.message }, { status: 500 });
    }

    // 3. Create account and member savings if needed
    if (member && selectedProductId) {
      const selectedProduct = savingProducts.find((p: any) => p.id === selectedProductId);
      const productName = selectedProduct?.name || 'Main Wallet';
      
      const { data: existingMs } = await supabaseAdmin.schema('kuntiy')
        .from('member_savings')
        .select('id, account_id, accounts!inner(is_active, deleted_at)')
        .eq('organization_id', orgId)
        .eq('member_id', member.id)
        .eq('savings_product_id', selectedProductId)
        .eq('status', 'active')
        .is('deleted_at', null)
        .eq('accounts.is_active', true)
        .is('accounts.deleted_at', null)
        .limit(1)
        .maybeSingle();

      if (!existingMs) {
        const { data: newAccount, error: accountError } = await supabaseAdmin.schema('kuntiy').from('accounts').insert({
          organization_id: orgId,
          member_id: member.id,
          name: productName,
          account_category: 'asset',
          code: `WAL-${Math.floor(Math.random()*10000)}`,
          is_active: true,
          cached_balance: 0.00
        }).select('id').single();
        
        if (accountError) {
          console.error("API Account Error:", accountError);
        } else if (newAccount) {
          const { error: msError } = await supabaseAdmin.schema('kuntiy').from('member_savings').insert({
            organization_id: orgId,
            member_id: member.id,
            savings_product_id: selectedProductId,
            account_id: newAccount.id,
            status: 'active'
          });
          if (msError) console.error("API Member Savings Error:", msError);
        }
      }
    }

    return NextResponse.json({ success: true });

  } catch (err: any) {
    console.error('API Route Exception:', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
