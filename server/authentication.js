const { createClient } = require('@supabase/supabase-js');

function createSupabaseStaffAuthenticator(supabaseUrl, supabasePublishableKey) {
  return async token => {
    const client = createClient(supabaseUrl, supabasePublishableKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false
      },
      global: {
        headers: { Authorization: `Bearer ${token}` }
      }
    });
    const { data, error } = await client.auth.getUser(token);
    if (error || !data?.user) return null;

    const { data: profile, error: profileError } = await client
      .from('profiles')
      .select('id,role,account_status')
      .eq('id', data.user.id)
      .maybeSingle();
    if (profileError) throw profileError;
    if (!profile || profile.account_status !== 'Active') return null;
    return { userId: data.user.id, role: profile.role, client };
  };
}

module.exports = { createSupabaseStaffAuthenticator };
