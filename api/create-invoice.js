// Vercel serverless function: creates a Moyasar hosted invoice.
// Requires SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and MOYASAR_SECRET_KEY.

const { createClient } = require('@supabase/supabase-js');

const plans = {
  founders: { amount: 16900, label: 'Founders Edition' },
  monthly: { amount: 3900, label: 'Monthly membership' },
  annual: { amount: 31200, label: 'Annual membership' }
};

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Sign in first' });

    const sb = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    const { data: { user }, error: authError } = await sb.auth.getUser(token);
    if (authError || !user) {
      return res.status(401).json({ error: 'Invalid session' });
    }

    const { plan, fullName, phone } = req.body || {};
    if (!plans[plan]) return res.status(400).json({ error: 'Invalid plan' });

    if (!process.env.MOYASAR_SECRET_KEY) {
      return res.status(503).json({ error: 'Payments are not configured yet' });
    }

    if (!fullName || fullName.trim().length < 2) {
      return res.status(400).json({ error: 'Enter your full name' });
    }

    if (plan === 'founders') {
      const { count } = await sb.from('members')
        .select('id', { count: 'exact', head: true })
        .eq('plan', 'founders')
        .neq('status', 'suspended');

      if ((count || 0) >= 50) {
        return res.status(409).json({ error: 'Founders places are full' });
      }
    }

    const { data: order, error: insertError } = await sb.from('orders').insert({
      user_id: user.id,
      plan,
      amount_halalas: plans[plan].amount,
      customer_name: fullName.trim(),
      customer_email: user.email,
      customer_phone: phone || null,
      status: 'pending'
    }).select().single();

    if (insertError) throw insertError;

    const response = await fetch('https://api.moyasar.com/v1/invoices', {
      method: 'POST',
      headers: {
        'Authorization': 'Basic ' +
          Buffer.from(process.env.MOYASAR_SECRET_KEY + ':').toString('base64'),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        amount: plans[plan].amount,
        currency: 'SAR',
        description: 'Brain Freeze — ' + plans[plan].label,
        success_url: 'https://brainfreeezepadel.com/?payment=return',
        back_url: 'https://brainfreeezepadel.com/#membership',
        callback_url: 'https://brainfreeezepadel.com/api/moyasar-webhook',
        metadata: { order_id: order.id, user_id: user.id, plan }
      })
    });

    const invoice = await response.json();
    if (!response.ok) {
      throw new Error(invoice.message || 'Moyasar invoice creation failed');
    }

    await sb.from('orders')
      .update({ moyasar_invoice_id: invoice.id })
      .eq('id', order.id);

    return res.status(200).json({ url: invoice.url });

  } catch (e) {
    return res.status(500).json({ error: e.message || 'Checkout failed' });
  }
};
