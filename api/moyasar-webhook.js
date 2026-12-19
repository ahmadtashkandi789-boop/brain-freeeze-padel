const { createClient } = require('@supabase/supabase-js');

module.exports = async (req, res) => {
  if (!['POST', 'GET'].includes(req.method)) {
    return res.status(405).end();
  }

  try {
    const secret = process.env.MOYASAR_SECRET_KEY;
    if (!secret) {
      return res.status(503).json({ error: 'Payments not configured' });
    }

    const incoming = req.method === 'POST' ? (req.body || {}) : req.query;
    const invoiceId = incoming.id || incoming.invoice_id;

    if (!invoiceId) {
      return res.status(400).json({ error: 'Missing invoice ID' });
    }

    const response = await fetch(
      `https://api.moyasar.com/v1/invoices/${encodeURIComponent(invoiceId)}`,
      {
        headers: {
          Authorization: 'Basic ' + Buffer.from(secret + ':').toString('base64')
        }
      }
    );

    const invoice = await response.json();

    if (!response.ok) {
      return res.status(400).json({ error: 'Invoice verification failed' });
    }

    if (invoice.status !== 'paid') {
      return res.status(200).json({ received: true, status: invoice.status });
    }

    const meta = invoice.metadata || {};
    const prices = { founders: 16900, monthly: 3900, annual: 31200 };
    const expected = prices[meta.plan];

    if (!meta.order_id || !meta.user_id || !expected ||
        invoice.amount !== expected || invoice.currency !== 'SAR') {
      return res.status(400).json({ error: 'Payment details do not match' });
    }

    const db = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    const { data: order, error } = await db
      .from('orders')
      .select('*')
      .eq('id', meta.order_id)
      .single();

    if (error || !order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.user_id !== meta.user_id ||
        order.amount_halalas !== expected ||
        order.plan !== meta.plan ||
        order.moyasar_invoice_id !== invoice.id) {
      return res.status(400).json({ error: 'Order mismatch' });
    }

    if (order.status === 'paid') {
      return res.status(200).json({ received: true, alreadyProcessed: true });
    }

    const now = new Date();
    const expiry = new Date(now);
    expiry.setMonth(expiry.getMonth() + (meta.plan === 'annual' ? 12 : 1));

    const { error: memberError } = await db.from('members').upsert({
      user_id: meta.user_id,
      full_name: order.customer_name,
      email: order.customer_email,
      phone: order.customer_phone,
      plan: meta.plan,
      status: 'active',
      starts_at: now.toISOString(),
      expires_at: expiry.toISOString(),
      moyasar_payment_id: invoice.payment_id || null
    }, { onConflict: 'user_id' });

    if (memberError) throw memberError;

    const { error: updateError } = await db.from('orders')
      .update({
        status: 'paid',
        moyasar_payment_id: invoice.payment_id || null,
        paid_at: now.toISOString()
      })
      .eq('id', order.id);

    if (updateError) throw updateError;

    return res.status(200).json({ received: true });

  } catch (error) {
    return res.status(500).json({ error: 'Payment processing failed' });
  }
};
