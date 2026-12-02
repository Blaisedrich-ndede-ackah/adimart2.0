/** Check the server-only recovery PIN without exposing its value to the client. */
export async function verifyAdminRecoveryPin(pin: string): Promise<boolean> {
  if (!/^\d{4}$/.test(pin)) return false;
  try {
    const response = await fetch('/api/manage-promotional-campaigns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'verify-recovery-pin', pin }),
    });
    if (!response.ok) return false;
    const result = await response.json() as { authorized?: boolean };
    return result.authorized === true;
  } catch {
    return false;
  }
}
