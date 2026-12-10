/**
 * The Detail table's columns in groups (10 Dec 2026, feedback 03 Dec: "group
 * the column chooser into tiles so a column is easier to find"). Keyed by the
 * Detail column key; another table's copy of a Detail column (`dt_<key>`) is
 * grouped the same way. A key not listed lands in "Other", so a new column is
 * never hidden from the chooser.
 */
export const DETAIL_GROUPS: { id: string; title: string; keys: string[] }[] = [
  {
    id: 'pr', title: 'Requisition (PR)',
    keys: ['prNo', 'prItem', 'descr', 'prQty', 'uom', 'reqDate', 'prDocType', 'pCat', 'prValueIdr',
      'prValuationPrice', 'requisitioner', 'prCreatedBy', 'wbs', 'prDeliveryDate'],
  },
  {
    id: 'approval', title: 'Approval & cycle',
    keys: ['prNextApprover', 'prL1', 'prL2', 'praDays', 'unrelDays', 'sourcingAgingDays', 'srcDays',
      'poNextApprover', 'poFull', 'poaDays', 'ageDays'],
  },
  {
    id: 'po', title: 'Order (PO)',
    keys: ['poNo', 'poItem', 'poSplit', 'poMatDesc', 'poQty', 'poUom', 'poDate', 'poDocType', 'poCreatedBy',
      'vendorCode', 'supplier'],
  },
  {
    id: 'price', title: 'Value & price',
    keys: ['currencyCode', 'netOrderValue', 'netOrderValueUsd', 'poValueIdr', 'netPrice', 'priceUnit',
      'orderPriceUnit', 'unitPrice', 'unitPriceIdr', 'dpAmount', 'dpDate'],
  },
  {
    id: 'delivery', title: 'Delivery & GR',
    keys: ['poDeliveryDate', 'grDate', 'grQtyTotal', 'grPrPct', 'delivDays', 'delvsgrDays', 'e2eDays',
      'grVsPrDeliveryDays', 'prToGrDays'],
  },
  {
    id: 'org', title: 'Status & organisation',
    keys: ['status', 'company', 'companyFull', 'plant', 'plantName', 'purchOrg', 'purchGroup',
      'matGroup', 'matCat', 'spendCategory'],
  },
];

const GROUP_OF = new Map<string, string>(DETAIL_GROUPS.flatMap((g) => g.keys.map((k) => [k, g.id] as const)));

/** The group a Detail column belongs to; `dt_` copies are read through. */
export function detailGroupOf(key: string): string {
  const k = key.startsWith('dt_') ? key.slice(3) : key;
  if (k.startsWith('coupa')) return 'coupa';
  return GROUP_OF.get(k) ?? 'other';
}

/** Group a column list in DETAIL_GROUPS order, then Other, then Coupa; empty groups dropped. */
export function groupColumns<T extends { key: string }>(cols: readonly T[]): { id: string; title: string; cols: T[] }[] {
  const order = [...DETAIL_GROUPS.map((g) => ({ id: g.id, title: g.title })),
    { id: 'other', title: 'Other' }, { id: 'coupa', title: 'From Coupa (live)' }];
  return order
    .map((g) => ({ ...g, cols: cols.filter((c) => detailGroupOf(c.key) === g.id) }))
    .filter((g) => g.cols.length > 0);
}
