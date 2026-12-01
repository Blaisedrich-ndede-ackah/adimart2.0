import { db, type LocalProduct } from '@/lib/dexie';

export type ForecastWindow = 30 | 60 | 90;
export type ForecastRisk = 'low' | 'watch' | 'urgent';

export interface InventoryForecastRow {
  product: LocalProduct;
  stock: number;
  averageDailySales: number;
  daysOfStock: number | null;
  projectedStockout: Date | null;
  leadTimeDays: number;
  onOrder: number;
  suggestedOrder: number;
  risk: ForecastRisk;
}

function finiteQuantity(value: unknown): number {
  const quantity = Number(value);
  return Number.isFinite(quantity) && quantity > 0 ? quantity : 0;
}

export async function calculateInventoryForecast(
  storeId: string,
  products: LocalProduct[],
  windowDays: ForecastWindow,
  defaultLeadTimeDays: number,
  now = new Date(),
): Promise<InventoryForecastRow[]> {
  const since = now.getTime() - windowDays * 86_400_000;
  const [transactions, items, purchaseOrders] = await Promise.all([
    db.transactions.where('store_id').equals(storeId).toArray(),
    db.transaction_items.where('store_id').equals(storeId).toArray(),
    db.purchase_orders.where('store_id').equals(storeId).toArray(),
  ]);
  const validTransactions = new Set(transactions
    .filter((transaction) => transaction.status === 'completed' && transaction.void_status !== 'voided')
    .filter((transaction) => {
      const time = new Date(transaction.created_at).getTime();
      return Number.isFinite(time) && time >= since && time <= now.getTime();
    })
    .map((transaction) => transaction.id));

  const soldByProduct = new Map<string, number>();
  for (const item of items) {
    if (!validTransactions.has(item.transaction_id)) continue;
    const quantity = finiteQuantity(item.base_quantity ?? item.quantity);
    if (quantity > 0) soldByProduct.set(item.product_id, (soldByProduct.get(item.product_id) || 0) + quantity);
  }

  const onOrderByProduct = new Map<string, number>();
  for (const order of purchaseOrders) {
    if (order.status !== 'ordered' && order.status !== 'partially_received') continue;
    let lines: unknown;
    try { lines = JSON.parse(order.items_json || '[]'); } catch { continue; }
    if (!Array.isArray(lines)) continue;
    for (const value of lines) {
      if (!value || typeof value !== 'object') continue;
      const line = value as { product_id?: unknown; quantity?: unknown; received_quantity?: unknown };
      if (typeof line.product_id !== 'string') continue;
      const remaining = Math.max(0, finiteQuantity(line.quantity) - finiteQuantity(line.received_quantity));
      if (remaining > 0) onOrderByProduct.set(line.product_id, (onOrderByProduct.get(line.product_id) || 0) + remaining);
    }
  }

  const calculatedAt = now.toISOString();
  const rows = products.filter((product) => product.is_active === 1).map((product) => {
    const averageDailySales = (soldByProduct.get(product.id) || 0) / windowDays;
    const stock = finiteQuantity(product.stock_level);
    const onOrder = onOrderByProduct.get(product.id) || 0;
    const leadTimeDays = Math.max(1, Math.min(365, Math.floor(Number(product.lead_time_days) || defaultLeadTimeDays || 7)));
    const daysOfStock = averageDailySales > 0 ? stock / averageDailySales : null;
    const projectedStockout = daysOfStock === null ? null : new Date(now.getTime() + daysOfStock * 86_400_000);
    const suggestedOrder = averageDailySales > 0
      ? Math.ceil(Math.max(0, averageDailySales * leadTimeDays - stock - onOrder))
      : 0;
    const risk: ForecastRisk = daysOfStock === null || daysOfStock > 14
      ? 'low'
      : daysOfStock < 7 ? 'urgent' : 'watch';
    return { product, stock, averageDailySales, daysOfStock, projectedStockout, leadTimeDays, onOrder, suggestedOrder, risk };
  });

  if (windowDays === 30) {
    await Promise.all(rows.map(({ product, averageDailySales }) => db.products.update(product.id, {
      avg_daily_sales_30d: averageDailySales,
      last_forecast_calculated_at: calculatedAt,
      synced: 0,
    })));
  }

  return rows.sort((a, b) => {
    if (a.risk !== b.risk) return a.risk === 'urgent' ? -1 : b.risk === 'urgent' ? 1 : a.risk === 'watch' ? -1 : 1;
    return (a.daysOfStock ?? Number.POSITIVE_INFINITY) - (b.daysOfStock ?? Number.POSITIVE_INFINITY);
  });
}

function csvCell(value: string | number): string {
  return `"${String(value).replace(/"/g, '""')}"`;
}

export function exportInventoryForecastCsv(rows: InventoryForecastRow[], windowDays: ForecastWindow): void {
  const header = ['Product', 'Current stock', 'Avg daily sales', 'Days of stock', 'Projected stockout', 'Lead time (days)', 'On order', 'Suggested reorder'];
  const body = rows.map((row) => [
    row.product.name,
    row.stock,
    row.averageDailySales.toFixed(3),
    row.daysOfStock === null ? 'No recent sales' : row.daysOfStock.toFixed(1),
    row.projectedStockout?.toISOString().slice(0, 10) || '',
    row.leadTimeDays,
    row.onOrder,
    row.suggestedOrder,
  ]);
  const csv = [header, ...body].map((line) => line.map((value) => csvCell(value)).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `adimat-inventory-forecast-${windowDays}d-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}
