import {
  calculateBps,
  splitGst,
  distributeProRata,
  calculateRoundOff,
} from '../utils';

export interface ComputeLineItem {
  _id?: any;
  kind: 'service' | 'product' | 'membership' | 'package' | 'wallet_topup' | 'voucher';
  refId: any;
  variantId?: any;
  variantName?: string;
  name: string;
  hsnSac?: string;
  qty: number;
  unitPricePaise: number;
  mrpPaise?: number;
  allowBillDiscount?: boolean;
  lineDiscount?: {
    type: 'amount' | 'pct';
    value: number; // paise if amount, bps if pct
  };
  staff?: {
    staffId: any;
    name: string;
    splitBps: number;
    commissionPaise?: number;
    rule?: {
      type: 'pct' | 'fixed' | 'slab';
      value?: number;
      slabs?: { uptoPaise: number; bps: number }[];
    };
    productBps?: number;
    planSaleBps?: number;
  }[];
  planRule?: {
    type: 'pct' | 'fixed';
    value: number;
  };
  consumablesUsed?: {
    productId: any;
    qty: number;
    costPaise: number;
  }[];
  gstBps?: number;
}

export interface ComputeBillInput {
  lines: ComputeLineItem[];
  billDiscount?: {
    type: 'amount' | 'pct';
    value: number;
  };
  redemptions?: {
    kind: 'package' | 'membership' | 'loyalty' | 'voucher';
    refId: any;
    lineId?: any;
    points?: number;
    amountPaise?: number;
    membershipDiscountBps?: number;
    membershipProductDiscountBps?: number;
    perSessionValuePaise?: number;
  }[];
  tips?: {
    staffId: any;
    staffName: string;
    amountPaise: number;
    payout: 'cash_today' | 'payroll';
  }[];
  payments?: {
    mode: 'cash' | 'upi' | 'card' | 'wallet' | 'bank';
    amountPaise: number;
    tenderedPaise?: number;
    ref?: string;
    businessDate?: string;
  }[];
  gstApplied: boolean;
  businessGstBps: number;
  pricesInclusive?: boolean;
  /** Marketing offer discount (already validated), spread over service and product lines after the bill discount. */
  offerDiscountPaise?: number;
}

export interface ComputeBillOutput {
  lines: (ComputeLineItem & {
    discountPaise: number;
    taxablePaise: number;
    recognizedRevenuePaise: number;
    gstBps: number;
    cgstPaise: number;
    sgstPaise: number;
    totalPaise: number;
  })[];
  totals: {
    grossPaise: number;
    discountPaise: number;
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    roundOffPaise: number;
    totalPaise: number;
    voucherAppliedPaise: number;
    prepaidLiabilityPaise: number;
    recognizedRevenuePaise: number;
    paidPaise: number;
    duePaise: number;
    totalTipsPaise: number;
    offerDiscountPaise: number;
  };
}

function splitInclusiveGst(inclusivePaise: number, gstBps: number): { taxablePaise: number; cgstPaise: number; sgstPaise: number } {
  if (inclusivePaise <= 0 || gstBps <= 0) {
    return { taxablePaise: inclusivePaise, cgstPaise: 0, sgstPaise: 0 };
  }
  const halfBps = gstBps / 2;
  const cgstPaise = Math.round((inclusivePaise * halfBps) / (10000 + gstBps));
  const sgstPaise = Math.round((inclusivePaise * halfBps) / (10000 + gstBps));
  const taxablePaise = inclusivePaise - cgstPaise - sgstPaise;
  return { taxablePaise, cgstPaise, sgstPaise };
}

export function computeBill(input: ComputeBillInput): ComputeBillOutput {
  const {
    lines,
    billDiscount,
    redemptions = [],
    tips = [],
    payments = [],
    gstApplied,
    businessGstBps,
    pricesInclusive = false,
    offerDiscountPaise = 0,
  } = input;

  // Membership discounts (highest applicable rate across active/same-bill memberships)
  const membershipRedemptions = redemptions.filter((r) => r.kind === 'membership');
  const membershipServiceBps = membershipRedemptions.reduce((m, r) => Math.max(m, r.membershipDiscountBps || 0), 0);
  const membershipProductBps = membershipRedemptions.reduce((m, r) => Math.max(m, r.membershipProductDiscountBps || 0), 0);

  let totalGrossPaise = 0;
  const lineDrafts = lines.map((line, idx) => {
    if (line.kind === 'product' && line.mrpPaise !== undefined && line.unitPricePaise > line.mrpPaise) {
      throw new Error(`Retail unit price (${line.unitPricePaise}) cannot exceed MRP (${line.mrpPaise}) for ${line.name}`);
    }

    const grossPaise = line.unitPricePaise * line.qty;
    totalGrossPaise += grossPaise;

    // 1. Line discount
    let lineDiscountPaise = 0;
    if (line.lineDiscount) {
      if (line.lineDiscount.type === 'amount') {
        lineDiscountPaise = Math.min(grossPaise, line.lineDiscount.value);
      } else if (line.lineDiscount.type === 'pct') {
        lineDiscountPaise = Math.min(grossPaise, calculateBps(grossPaise, line.lineDiscount.value));
      }
    }

    // 2. Membership discount: applies to services (serviceDiscountBps) and retail products (productDiscountBps)
    let membershipDiscountPaise = 0;
    const remainingVal = grossPaise - lineDiscountPaise;
    if (line.kind === 'service' && membershipServiceBps > 0) {
      membershipDiscountPaise = calculateBps(remainingVal, membershipServiceBps);
    } else if (line.kind === 'product' && membershipProductBps > 0) {
      membershipDiscountPaise = calculateBps(remainingVal, membershipProductBps);
    }

    // Check package redemption for this line
    const isPackageRedeemed = redemptions.some(
      (r) => r.kind === 'package' && (r.lineId?.toString() === line._id?.toString() || r.lineId === idx.toString())
    );

    const isBillDiscountEligible =
      line.allowBillDiscount !== undefined
        ? line.allowBillDiscount
        : line.kind !== 'membership' && line.kind !== 'package' && line.kind !== 'voucher' && line.kind !== 'wallet_topup';

    const preBillDiscountValue = isPackageRedeemed ? 0 : Math.max(0, grossPaise - lineDiscountPaise - membershipDiscountPaise);
    const billDiscountBase = isBillDiscountEligible ? preBillDiscountValue : 0;

    return {
      ...line,
      grossPaise,
      lineDiscountPaise,
      membershipDiscountPaise,
      isPackageRedeemed,
      preBillDiscountValue,
      billDiscountBase,
    };
  });

  // 3. Bill discount pro-rata spread over eligible lines
  let totalBillDiscountPaise = 0;
  const sumBillDiscountBase = lineDrafts.reduce((acc, l) => acc + l.billDiscountBase, 0);

  if (billDiscount && sumBillDiscountBase > 0) {
    if (billDiscount.type === 'amount') {
      totalBillDiscountPaise = Math.min(sumBillDiscountBase, billDiscount.value);
    } else if (billDiscount.type === 'pct') {
      totalBillDiscountPaise = Math.min(sumBillDiscountBase, calculateBps(sumBillDiscountBase, billDiscount.value));
    }
  }

  const billDiscountShares = distributeProRata(
    totalBillDiscountPaise,
    lineDrafts.map((l) => l.billDiscountBase)
  );

  // 3b. Marketing offer: services and products only
  const offerBase = lineDrafts.map((l, i) =>
    l.kind === 'service' || l.kind === 'product' ? Math.max(0, l.preBillDiscountValue - billDiscountShares[i]) : 0
  );
  const appliedOfferPaise = Math.min(offerDiscountPaise, offerBase.reduce((a, b) => a + b, 0));
  const offerShares = distributeProRata(appliedOfferPaise, offerBase);

  // 4. Loyalty redemption discount (pre-tax) vs Voucher (post-tax prepaid settlement)
  const loyaltyDiscountPaise = redemptions
    .filter((r) => r.kind === 'loyalty')
    .reduce((sum, r) => sum + (r.amountPaise || 0), 0);

  const loyaltyShares = distributeProRata(
    loyaltyDiscountPaise,
    lineDrafts.map((l, i) => Math.max(0, l.preBillDiscountValue - billDiscountShares[i] - offerShares[i]))
  );

  const voucherValuePaise = redemptions
    .filter((r) => r.kind === 'voucher')
    .reduce((sum, r) => sum + (r.amountPaise || 0), 0);

  // 5. Final line values, GST, revenue recognition, and commission
  let totalTaxablePaise = 0;
  let totalCgstPaise = 0;
  let totalSgstPaise = 0;
  let totalAllDiscountsPaise = 0;
  let totalPrepaidLiabilityPaise = 0;
  let totalRecognizedRevenuePaise = 0;

  const computedLines = lineDrafts.map((l, i) => {
    const netAmountPaise = l.isPackageRedeemed
      ? 0
      : Math.max(0, l.preBillDiscountValue - billDiscountShares[i] - offerShares[i] - loyaltyShares[i]);

    const lineTotalDiscount = l.grossPaise - netAmountPaise;
    totalAllDiscountsPaise += lineTotalDiscount;

    // GST calculation (BR-02)
    // Wallet top-ups and vouchers carry no GST at sale; retail products are always GST-inclusive
    const isExemptFromGst = l.kind === 'wallet_topup' || l.kind === 'voucher';
    const isInclusive = l.kind === 'product' ? true : Boolean(pricesInclusive);
    let gstBps = 0;
    let taxablePaise = netAmountPaise;
    let cgstPaise = 0;
    let sgstPaise = 0;

    if (gstApplied && !isExemptFromGst && netAmountPaise > 0) {
      gstBps = l.kind === 'product' && l.gstBps !== undefined ? l.gstBps : businessGstBps || 1800;

      if (gstBps > 0) {
        if (isInclusive) {
          const split = splitInclusiveGst(netAmountPaise, gstBps);
          taxablePaise = split.taxablePaise;
          cgstPaise = split.cgstPaise;
          sgstPaise = split.sgstPaise;
        } else {
          const gst = splitGst(taxablePaise, gstBps);
          cgstPaise = gst.cgstPaise;
          sgstPaise = gst.sgstPaise;
        }
        totalCgstPaise += cgstPaise;
        totalSgstPaise += sgstPaise;
      }
    }

    totalTaxablePaise += taxablePaise;
    const lineTotalPaise = taxablePaise + cgstPaise + sgstPaise;

    // Revenue recognition vs prepaid liability (P0-4)
    const isPrepaidLiabilitySale = l.kind === 'wallet_topup' || l.kind === 'voucher' || l.kind === 'package';
    let recognizedRevenuePaise = 0;
    if (l.isPackageRedeemed) {
      const pkgRedeem = redemptions.find(
        (r) => r.kind === 'package' && (r.lineId?.toString() === l._id?.toString() || r.lineId === i.toString())
      );
      const sessionVal = pkgRedeem?.perSessionValuePaise || 0;
      if (gstApplied && pricesInclusive && (businessGstBps || 1800) > 0 && sessionVal > 0) {
        recognizedRevenuePaise = splitInclusiveGst(sessionVal, businessGstBps || 1800).taxablePaise;
      } else {
        recognizedRevenuePaise = sessionVal;
      }
    } else if (isPrepaidLiabilitySale) {
      recognizedRevenuePaise = 0;
      totalPrepaidLiabilityPaise += taxablePaise;
    } else {
      recognizedRevenuePaise = taxablePaise;
    }
    totalRecognizedRevenuePaise += recognizedRevenuePaise;

    // Commission calculation (BR-03): on ex-GST post-discount value
    const lineCommissions = (l.staff || []).map((st) => {
      let baseCommissionValue = taxablePaise;

      if (l.isPackageRedeemed) {
        const pkgRedeem = redemptions.find(
          (r) => r.kind === 'package' && (r.lineId?.toString() === l._id?.toString() || r.lineId === i.toString())
        );
        if (pkgRedeem && pkgRedeem.perSessionValuePaise) {
          baseCommissionValue = pkgRedeem.perSessionValuePaise;
        }
      }

      let lineCommissionPaise = 0;
      if (l.kind === 'service' && st.rule) {
        if (st.rule.type === 'pct' && st.rule.value) {
          lineCommissionPaise = calculateBps(baseCommissionValue, st.rule.value);
        } else if (st.rule.type === 'fixed' && st.rule.value) {
          lineCommissionPaise = st.rule.value * l.qty;
        } else if (st.rule.type === 'slab' && st.rule.slabs?.length) {
          const slabs = [...st.rule.slabs].sort((a, b) => a.uptoPaise - b.uptoPaise);
          const slab = slabs.find((sl) => baseCommissionValue <= sl.uptoPaise) || slabs[slabs.length - 1];
          lineCommissionPaise = calculateBps(baseCommissionValue, slab.bps);
        }
      } else if (l.kind === 'product' && st.productBps) {
        lineCommissionPaise = calculateBps(baseCommissionValue, st.productBps);
      } else if (l.kind === 'membership' || l.kind === 'package' || l.kind === 'voucher') {
        if (l.planRule) {
          lineCommissionPaise =
            l.planRule.type === 'pct'
              ? calculateBps(baseCommissionValue, l.planRule.value)
              : l.planRule.value * l.qty;
        } else if (st.planSaleBps) {
          lineCommissionPaise = calculateBps(baseCommissionValue, st.planSaleBps);
        }
      }
      return lineCommissionPaise;
    });

    const splits = (l.staff || []).map((st) => st.splitBps || 10000);
    const sameRule = lineCommissions.every((c) => c === lineCommissions[0]);
    const shares =
      sameRule && lineCommissions.length > 1
        ? distributeProRata(calculateBps(lineCommissions[0], splits.reduce((a, b) => a + b, 0)), splits)
        : lineCommissions.map((c, idx) => calculateBps(c, splits[idx]));

    const computedStaff = (l.staff || []).map((st, idx) => ({
      staffId: st.staffId,
      name: st.name,
      splitBps: splits[idx],
      commissionPaise: shares[idx],
    }));

    return {
      _id: l._id,
      kind: l.kind,
      refId: l.refId,
      variantId: l.variantId,
      variantName: l.variantName,
      name: l.name,
      hsnSac: l.hsnSac,
      qty: l.qty,
      unitPricePaise: l.unitPricePaise,
      lineDiscount: l.lineDiscount,
      discountPaise: lineTotalDiscount,
      taxablePaise,
      recognizedRevenuePaise,
      gstBps,
      cgstPaise,
      sgstPaise,
      totalPaise: lineTotalPaise,
      staff: computedStaff,
      consumablesUsed: l.consumablesUsed,
    };
  });

  const unroundedTotalPaise = totalTaxablePaise + totalCgstPaise + totalSgstPaise;
  const { roundOffPaise, roundedTotalPaise } = calculateRoundOff(unroundedTotalPaise);

  const voucherAppliedPaise = Math.min(roundedTotalPaise, voucherValuePaise);
  const totalTipsPaise = tips.reduce((sum, t) => sum + t.amountPaise, 0);
  const totalPaidPaise = payments.reduce((sum, p) => sum + p.amountPaise, 0);

  const totalPayablePaise = Math.max(0, roundedTotalPaise - voucherAppliedPaise) + totalTipsPaise;
  const duePaise = Math.max(0, totalPayablePaise - totalPaidPaise);

  return {
    lines: computedLines,
    totals: {
      grossPaise: totalGrossPaise,
      discountPaise: totalAllDiscountsPaise,
      taxablePaise: totalTaxablePaise,
      cgstPaise: totalCgstPaise,
      sgstPaise: totalSgstPaise,
      roundOffPaise,
      totalPaise: roundedTotalPaise,
      voucherAppliedPaise,
      prepaidLiabilityPaise: totalPrepaidLiabilityPaise,
      recognizedRevenuePaise: totalRecognizedRevenuePaise,
      paidPaise: totalPaidPaise,
      duePaise,
      totalTipsPaise,
      offerDiscountPaise: appliedOfferPaise,
    },
  };
}
