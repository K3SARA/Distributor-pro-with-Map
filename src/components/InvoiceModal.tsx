import React, { useState, useEffect } from 'react';
import {
  X,
  Printer,
  Bluetooth,
  FileText,
  Check,
  Loader2,
  Smartphone,
  Settings
} from 'lucide-react';
import { Order, SystemSettings } from '../types';
import { useCurrency } from '../context/CurrencyContext';
import { OrderService, SettingsService } from '../services/api';
import {
  printToBluetoothThermalPrinter,
  executeSystemPrint,
  build80mmEscPosReceipt,
  getLastUsedPrinter
} from '../utils/bluetoothPrinter';
import { BluetoothPrinterModal } from './BluetoothPrinterModal';
import { Capacitor } from '@capacitor/core';
import { BRAND } from '../config/brand';

interface InvoiceModalProps {
  order: Order | null;
  onClose: () => void;
  defaultFormat?: '80mm' | 'a4';
}

export const InvoiceModal: React.FC<InvoiceModalProps> = ({
  order,
  onClose,
  defaultFormat = '80mm'
}) => {
  const { formatMoney } = useCurrency();
  const [companySettings, setCompanySettings] = useState<SystemSettings | null>(null);
  const [format, setFormat] = useState<'80mm' | 'a4'>(defaultFormat);
  const [btStatus, setBtStatus] = useState<string | null>(null);
  const [btLoading, setBtLoading] = useState<boolean>(false);
  const [btSuccess, setBtSuccess] = useState<boolean>(false);
  const [showBtPicker, setShowBtPicker] = useState<boolean>(false);
  const [receiptBytes, setReceiptBytes] = useState<Uint8Array | null>(null);
  const [loadedOrder, setLoadedOrder] = useState<Order | null>(order);
  const [loadingDetails, setLoadingDetails] = useState<boolean>(false);

  useEffect(() => {
    setLoadedOrder(order);
    if (order) {
      SettingsService.get()
        .then((s) => setCompanySettings(s))
        .catch(() => {});

      if (order.id && (!order.items || order.items.length === 0)) {
        setLoadingDetails(true);
        OrderService.getById(order.id)
          .then((fullOrder) => {
            if (fullOrder) setLoadedOrder(fullOrder);
          })
          .catch((err) => {
            console.error('Failed to fetch full order details:', err);
          })
          .finally(() => setLoadingDetails(false));
      }
    }
  }, [order]);

  const activeOrder = loadedOrder || order;

  if (!activeOrder) return null;

  const items = activeOrder.items || [];
  const returns = activeOrder.returns || [];
  const customer = activeOrder.customer;
  const lorry = activeOrder.lorry;

  const handleSystemPrint = () => {
    executeSystemPrint();
  };

  const handleBluetoothPrint = async () => {
    if (!activeOrder) return;
    const bytes = build80mmEscPosReceipt(activeOrder, companySettings);
    setReceiptBytes(bytes);

    if (Capacitor.isNativePlatform()) {
      const last = getLastUsedPrinter();
      if (!last) {
        setShowBtPicker(true);
        return;
      }
    }

    setBtLoading(true);
    setBtStatus('Connecting Bluetooth printer...');
    setBtSuccess(false);

    try {
      const result = await printToBluetoothThermalPrinter(
        activeOrder,
        companySettings,
        (status) => setBtStatus(status)
      );

      if (result.success) {
        setBtSuccess(true);
        setTimeout(() => {
          setBtStatus(null);
          setBtLoading(false);
          setBtSuccess(false);
        }, 3000);
      } else if (result.needsPicker) {
        setBtLoading(false);
        setBtStatus(null);
        setShowBtPicker(true);
      } else {
        setBtLoading(false);
        setBtStatus(result.message);
        setTimeout(() => setBtStatus(null), 4000);
      }
    } catch (err: any) {
      setBtLoading(false);
      setBtStatus(err?.message || 'Bluetooth printing failed');
      setTimeout(() => setBtStatus(null), 4000);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[100] bg-black/50 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
      style={{ zIndex: 100 }}
    >
      <div className={`bg-white rounded-2xl sm:rounded-3xl shadow-2xl w-full overflow-hidden flex flex-col max-h-[95vh] transition-all duration-200 ${
        format === '80mm' ? 'max-w-md' : 'max-w-2xl'
      }`}>
        {/* Modal Controls Toolbar */}
        <div className="px-3 sm:px-5 py-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2 bg-slate-50/80 print:hidden shrink-0">
          <div className="flex items-center gap-1.5 sm:gap-2">
            {/* Format Switcher */}
            <div className="flex items-center bg-slate-200/80 p-0.5 rounded-xl text-xs font-semibold">
              <button
                type="button"
                onClick={() => setFormat('80mm')}
                className={`px-2.5 py-1 rounded-lg flex items-center gap-1 transition ${
                  format === '80mm'
                    ? 'bg-white text-blue-700 shadow-2xs font-bold'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
                title="80mm Thermal Receipt (Mobile / Bluetooth)"
              >
                <Smartphone className="w-3.5 h-3.5 text-blue-600" />
                <span>80mm Thermal</span>
              </button>

              <button
                type="button"
                onClick={() => setFormat('a4')}
                className={`px-2.5 py-1 rounded-lg flex items-center gap-1 transition ${
                  format === 'a4'
                    ? 'bg-white text-blue-700 shadow-2xs font-bold'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
                title="Full A4 / Slip"
              >
                <FileText className="w-3.5 h-3.5 text-slate-500" />
                <span>A4 Slip</span>
              </button>
            </div>

            {activeOrder.paperBillNumber && (
              <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200 text-slate-700 hidden sm:inline">
                Slip: {activeOrder.paperBillNumber}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {/* Direct Bluetooth Print button */}
            <button
              type="button"
              onClick={handleBluetoothPrint}
              disabled={btLoading}
              className="px-2.5 sm:px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-2xs transition disabled:opacity-60 cursor-pointer"
              title="Connect & Print directly to any Bluetooth thermal printer (ESC/POS)"
            >
              {btLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : btSuccess ? (
                <Check className="w-3.5 h-3.5 text-emerald-300" />
              ) : (
                <Bluetooth className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">
                {btLoading ? 'Printing...' : btSuccess ? 'Printed!' : 'Bluetooth Print'}
              </span>
            </button>

            {/* Select / Change Bluetooth Printer Modal trigger */}
            {Capacitor.isNativePlatform() && (
              <button
                type="button"
                onClick={() => {
                  if (activeOrder) {
                    setReceiptBytes(build80mmEscPosReceipt(activeOrder, companySettings));
                  }
                  setShowBtPicker(true);
                }}
                className="p-1.5 text-slate-500 hover:text-indigo-600 rounded-xl hover:bg-indigo-50 border border-slate-200 transition cursor-pointer"
                title="Select or Switch Paired Bluetooth Thermal Printer"
              >
                <Settings className="w-3.5 h-3.5 text-indigo-600" />
              </button>
            )}

            {/* Standard System Print Button */}
            <button
              type="button"
              onClick={handleSystemPrint}
              className="px-3 sm:px-3.5 py-1.5 bg-[#0071E3] hover:bg-blue-600 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-2xs transition cursor-pointer"
              title="Print via System Print Spooler (Supports all Bluetooth / USB printers)"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print {format === '80mm' ? '80mm' : 'Bill'}</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-600 rounded-xl hover:bg-slate-100 transition cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Live Bluetooth Status Banner (if active) */}
        {btStatus && (
          <div className={`px-4 py-2 text-xs font-medium flex items-center gap-2 border-b print:hidden transition-all ${
            btSuccess
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : btStatus.includes('failed') || btStatus.includes('not supported') || btStatus.includes('cancelled')
              ? 'bg-amber-50 text-amber-800 border-amber-200'
              : 'bg-blue-50 text-blue-800 border-blue-200 animate-pulse'
          }`}>
            {btSuccess ? (
              <Check className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <Bluetooth className="w-4 h-4 text-indigo-600 shrink-0" />
            )}
            <span className="truncate">{btStatus}</span>
          </div>
        )}

        {/* Printable Delivery Note & Invoice Body */}
        <div id="printable-invoice" className="overflow-y-auto bg-slate-100/50 p-2 sm:p-4">
          {format === '80mm' ? (
            /* ========================================================
               80MM THERMAL RECEIPT LAYOUT (OPTIMIZED FOR BLUETOOTH PRINTERS)
               ======================================================== */
            <div className="receipt-80mm max-w-[320px] w-full mx-auto bg-white p-3.5 sm:p-4 shadow-sm border border-slate-200 rounded-xl text-black font-mono text-[11px] leading-tight select-text">
              {/* Receipt Logo & Header */}
              <div className="text-center space-y-1 pb-2">
                {/* Wasthra Ceylon emblem */}
                <div className="flex justify-center mb-1.5">
                  <img
                    src={BRAND.emblem}
                    alt={BRAND.name}
                    className="w-16 h-16 sm:w-20 sm:h-20 object-contain mx-auto rounded-xl border border-slate-200/60 shadow-2xs print:border-none"
                  />
                </div>

                <h2 className="text-sm sm:text-base font-black tracking-wider uppercase text-black leading-tight">
                  {companySettings?.companyName || BRAND.legalName}
                </h2>
                
                <p className="text-[10px] sm:text-[10.5px] text-black font-medium leading-tight">
                  {companySettings?.address || BRAND.address}
                </p>
                <p className="text-[10px] sm:text-[10.5px] text-black font-bold">
                  Tel: {companySettings?.phone || BRAND.phone}
                </p>
                {companySettings?.registrationNumber && (
                  <p className="text-[9px] text-black">Reg/VAT: {companySettings.registrationNumber}</p>
                )}
              </div>

              {/* Header Double Divider */}
              <div className="border-t-2 border-black my-1.5" />
              <div className="text-center font-bold text-[11px] py-0.5 tracking-wider">
                {activeOrder.isExchangeOrder || (items.length > 0 && returns.length > 0)
                  ? '*** GOODS RETURN & EXCHANGE SLIP ***'
                  : (activeOrder.orderNumber?.startsWith('RET-') || (items.length === 0 && returns.length > 0)
                    ? '*** GOODS RETURN CREDIT VOUCHER ***'
                    : '*** SALES BILL / DELIVERY SLIP ***')}
              </div>
              <div className="border-t border-black border-dashed my-1.5" />

              {/* Bill Details */}
              <div className="space-y-0.5 text-[10px]">
                <div className="flex justify-between">
                  <span>Date: {new Date(activeOrder.createdAt).toLocaleDateString()}</span>
                  <span>Time: {new Date(activeOrder.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                </div>
                <div className="flex justify-between font-bold">
                  <span>Bill #: {activeOrder.paperBillNumber || activeOrder.orderNumber}</span>
                  <span>Ref: {activeOrder.orderNumber}</span>
                </div>
                {lorry && (
                  <div>
                    <span className="font-semibold">Lorry:</span> {lorry.vehicleNumber} ({lorry.driverName})
                  </div>
                )}
                {(activeOrder.route?.name || lorry?.route?.name) && (
                  <div>
                    <span className="font-semibold">Route:</span> {activeOrder.route?.name || lorry?.route?.name}
                  </div>
                )}
              </div>

              {/* Customer Box */}
              <div className="border-t border-black border-dashed my-1.5" />
              <div className="text-[10px] space-y-0.5">
                <div className="font-bold">
                  Customer: {customer?.name || 'Walk-in Customer'} {customer?.code ? `[${customer.code}]` : ''}
                </div>
                {customer?.companyName && (
                  <div>Shop: {customer.companyName}</div>
                )}
                {(customer?.deliveryAddress || customer?.city) && (
                  <div>Addr: {customer?.deliveryAddress || customer?.city}</div>
                )}
                {customer?.phone && (
                  <div>Tel: {customer.phone}</div>
                )}
              </div>

              {/* Items Table (2-line 80mm format: Item name line 1, Qty x Price & Total line 2) */}
              {items.length > 0 && (
                <>
                  <div className="border-t-2 border-black my-1.5" />
                  <div className="flex justify-between font-bold text-[10px] pb-1">
                    <span>ITEM DESCRIPTION</span>
                    <span>TOTAL</span>
                  </div>
                  <div className="border-t border-black border-dashed mb-1.5" />

                  <div className="space-y-1.5 text-[10px]">
                    {items.map((item) => (
                      <div key={item.id} className="leading-tight">
                        <div className="font-bold break-words">{item.product?.name || 'Item'}</div>
                        <div className="flex justify-between pl-1">
                          <span>
                            {item.quantity} {item.product?.unit || 'pcs'} x {formatMoney(item.unitPrice)}
                          </span>
                          <span className="font-bold">{formatMoney(item.lineTotal)}</span>
                        </div>
                        {item.discountAmount !== undefined && item.discountAmount > 0 && (
                          <div className="pl-1 text-[9px] text-black">
                            &gt;&gt; ITEM DISC{item.discountPercent ? ` (${item.discountPercent}%)` : ''}: -{formatMoney(item.discountAmount)}
                          </div>
                        )}
                        {item.freeQuantity > 0 && (
                          <div className="pl-1 font-bold text-[9px] text-black">
                            &gt;&gt; FREE PROMO: +{item.freeQuantity} {item.product?.unit || 'pcs'} (Rs. 0.00)
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}

              {loadingDetails && (
                <div className="flex items-center justify-center gap-1.5 py-3 text-slate-500 font-sans">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0E5530]" />
                  <span>Loading items...</span>
                </div>
              )}
              {items.length === 0 && returns.length === 0 && !loadingDetails && (
                <div className="text-center py-2 text-slate-400 font-sans italic text-[9.5px]">
                  No items recorded for this bill.
                </div>
              )}

              {/* Returned & Damaged Items (80mm) */}
              {returns && returns.length > 0 && (
                <>
                  <div className="border-t border-black border-dashed my-1.5" />
                  <div className="flex justify-between font-bold text-[10px] pb-1">
                    <span>RETURNED / DAMAGED ITEMS</span>
                    <span>DEDUCT</span>
                  </div>
                  <div className="border-t border-black border-dashed mb-1.5" />
                  <div className="space-y-1 text-[10px]">
                    {returns.map((ret) => (
                      <div key={ret.id} className="leading-tight">
                        <div className="font-bold break-words">
                          [{ret.returnType === 'DAMAGE' ? 'DMG' : 'RET'}] {ret.product?.name || 'Product'}
                        </div>
                        <div className="flex justify-between pl-1">
                          <span>
                            {ret.quantity} {ret.product?.unit || 'pcs'} x {formatMoney(ret.unitPrice)}
                            {ret.reason ? ` (${ret.reason})` : ''}
                          </span>
                          <span className="font-bold text-black">-{formatMoney(ret.total)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {/* Totals Section */}
              <div className="border-t border-black border-dashed my-1.5" />
              <div className="space-y-1 text-[10px]">
                <div className="flex justify-between">
                  <span>Subtotal:</span>
                  <span>{formatMoney(activeOrder.subtotal || 0)}</span>
                </div>

                {items.some((i) => (i.freeQuantity || 0) > 0) && (
                  <div className="flex justify-between font-semibold">
                    <span>Promotional Units:</span>
                    <span>
                      {items.reduce((acc, i) => acc + (i.freeQuantity || 0), 0)} Free pcs
                    </span>
                  </div>
                )}

                {(activeOrder.discountAmount || 0) > 0 && (
                  <div className="flex justify-between">
                    <span>Discount:</span>
                    <span>-{formatMoney(activeOrder.discountAmount)}</span>
                  </div>
                )}

                {activeOrder.returnAmount !== undefined && activeOrder.returnAmount > 0 && (
                  <div className="flex justify-between font-bold">
                    <span>Returns / Damages:</span>
                    <span>-{formatMoney(activeOrder.returnAmount)}</span>
                  </div>
                )}

                {activeOrder.appliedCreditAmount !== undefined && activeOrder.appliedCreditAmount > 0 && (
                  <div className="flex justify-between font-bold text-amber-800">
                    <span>Prior Return Credit:</span>
                    <span>-{formatMoney(activeOrder.appliedCreditAmount)}</span>
                  </div>
                )}

                <div className="border-t-2 border-black my-1" />
                <div className="flex justify-between text-xs font-black py-0.5">
                  <span>NET TOTAL:</span>
                  <span>{formatMoney(activeOrder.netTotal || 0)}</span>
                </div>
                <div className="border-t-2 border-black my-1" />

                <div className="flex justify-between">
                  <span>Payment Method:</span>
                  <span className="font-bold">{activeOrder.paymentMethod || 'CASH'}</span>
                </div>
                <div className="flex justify-between">
                  <span>Amount Paid:</span>
                  <span className="font-bold">{formatMoney(activeOrder.cashReceived || 0)}</span>
                </div>

                {(activeOrder.netTotal || 0) - (activeOrder.cashReceived || 0) > 0 && (
                  <div className="flex justify-between font-bold">
                    <span>Credit Balance Due:</span>
                    <span>{formatMoney((activeOrder.netTotal || 0) - (activeOrder.cashReceived || 0))}</span>
                  </div>
                )}

                {(activeOrder.cashReceived || 0) > (activeOrder.netTotal || 0) && (
                  <div className="flex justify-between font-bold">
                    <span>Change Returned:</span>
                    <span>{formatMoney((activeOrder.cashReceived || 0) - (activeOrder.netTotal || 0))}</span>
                  </div>
                )}
              </div>

              {activeOrder.notes && (
                <>
                  <div className="border-t border-black border-dashed my-1.5" />
                  <div className="text-[9px]">
                    <span className="font-bold">Notes:</span> {activeOrder.notes}
                  </div>
                </>
              )}

              {/* Policy & Terms */}
              <div className="border-t border-black border-dashed my-2" />
              <div className="text-center text-[9px] space-y-0.5">
                {companySettings?.invoiceFooterNote ? (
                  <p>{companySettings.invoiceFooterNote}</p>
                ) : (
                  <>
                    <p>Goods received in satisfactory condition.</p>
                    <p className="font-bold">Thank you for your business!</p>
                  </>
                )}
              </div>

              {/* Tear-off Signatures */}
              <div className="mt-4 pt-2 border-t border-black border-dashed text-[9px] space-y-3">
                <div className="flex justify-between items-end gap-2">
                  <div>
                    <p className="font-bold mb-3">Delivered By:</p>
                    <div className="border-b border-black w-24"></div>
                    <p className="mt-0.5 text-[8px]">{lorry?.driverName || 'Driver Sign'}</p>
                  </div>
                  <div className="text-right">
                    <p className="font-bold mb-3">Received By:</p>
                    <div className="border-b border-black w-24 ml-auto"></div>
                    <p className="mt-0.5 text-[8px]">Shop Stamp / Sign</p>
                  </div>
                </div>
              </div>

              {/* Powered By Footer */}
              <div className="mt-3 pt-2 border-t border-black border-dashed text-center space-y-0.5 select-none text-black">
                <p className="text-[9px] font-semibold tracking-wide">
                  Powered By J&amp;co. Software Solution
                </p>
                <p className="text-[8.5px] font-mono font-medium">
                  +94 77 065 4279
                </p>
              </div>

              {/* Bottom Thermal Paper Margin */}
              <div className="pt-3 text-center text-[8px] text-slate-400 print:text-black">
                - - - - - - - - - - - - - - - - - -
              </div>
            </div>
          ) : (
            /* ========================================================
               A4 / FULL SLIP LAYOUT (OFFICE / DESKTOP DISPATCH)
               ======================================================== */
            <div className="bg-white p-5 sm:p-8 rounded-2xl shadow-sm border border-slate-200 space-y-5 text-slate-900">
              {/* Header */}
              <div className="flex flex-col sm:flex-row justify-between items-start gap-3 border-b border-slate-200 pb-4">
                <div>
                  <h2 className="text-xl font-bold tracking-tight text-slate-900">
                    {activeOrder.isExchangeOrder || (items.length > 0 && returns.length > 0)
                      ? 'GOODS RETURN & EXCHANGE SLIP'
                      : (activeOrder.orderNumber?.startsWith('RET-') || (items.length === 0 && returns.length > 0)
                        ? 'GOODS RETURN CREDIT NOTE'
                        : 'DISTRIBUTION SALES BILL')}
                  </h2>
                  <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-500 mt-1">
                    <span>System Ref: {activeOrder.orderNumber}</span>
                    {activeOrder.paperBillNumber && (
                      <span className="text-blue-600 font-bold">Paper Bill #: {activeOrder.paperBillNumber}</span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Date: {new Date(activeOrder.createdAt).toLocaleDateString()} {new Date(activeOrder.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </p>
                </div>

                <div className="text-left sm:text-right space-y-2">
                  <div className="flex items-center gap-3 sm:justify-end">
                    <img
                      src={BRAND.emblem}
                      alt={BRAND.name}
                      className="w-12 h-12 object-contain rounded-xl border border-slate-100 shadow-2xs shrink-0"
                    />
                    <div>
                      <h3 className="font-bold text-sm text-slate-900">
                        {companySettings?.companyName || BRAND.legalName}
                      </h3>
                      <p className="text-xs text-slate-500">
                        {companySettings?.address || BRAND.address}
                      </p>
                      <p className="text-xs text-slate-500 font-mono">
                        Tel: {companySettings?.phone || BRAND.phone}
                      </p>
                    </div>
                  </div>

                  {lorry ? (
                    <div className="text-xs text-slate-600 space-y-0.5">
                      <p className="font-semibold text-slate-900">
                        Lorry: {lorry.vehicleNumber} ({lorry.driverName})
                      </p>
                      <p className="text-blue-600 font-medium">Route: {activeOrder.route?.name || lorry.route?.name || 'Local Route'}</p>
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500">Warehouse Central Counter</p>
                  )}
                </div>
              </div>

              {/* Client & Destination Details */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-slate-50/70 p-4 rounded-xl border border-slate-100 text-sm">
                <div>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Retail Outlet
                  </span>
                  <p className="font-bold text-slate-900">{customer?.name || 'Walk-in Customer'}</p>
                  {customer?.companyName && (
                    <p className="text-xs text-slate-600">{customer.companyName}</p>
                  )}
                  <p className="text-xs text-slate-600 mt-0.5">{customer?.deliveryAddress || customer?.city}</p>
                  <p className="text-xs text-slate-600 font-mono">{customer?.phone}</p>
                </div>

                <div className="text-left sm:text-right">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Account & Payment
                  </span>
                  <p className="text-xs text-slate-600">
                    Client Code: <span className="font-mono font-semibold text-slate-900">{customer?.code || 'N/A'}</span>
                  </p>
                  <p className="text-xs text-slate-600">
                    Payment Mode: <span className="font-semibold text-slate-900">{activeOrder.paymentMethod || 'CASH'}</span>
                  </p>
                  <p className="text-xs text-slate-600">
                    Status: <span className="font-semibold text-slate-900">{activeOrder.paymentStatus}</span>
                  </p>
                  {activeOrder.notes && (
                    <div className="mt-1.5 text-xs text-slate-600 bg-white p-2 rounded-lg text-left border border-slate-200">
                      <strong>Notes:</strong> {activeOrder.notes}
                    </div>
                  )}
                </div>
              </div>

              {/* Items Table */}
              {(items.length > 0 || returns.length === 0) && (
                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-100 text-slate-500 text-[10px] font-semibold uppercase tracking-wider">
                      <tr>
                        <th className="p-2.5 pl-3">Item &amp; SKU</th>
                        <th className="p-2.5 text-center">Unit</th>
                        <th className="p-2.5 text-center">Qty</th>
                        <th className="p-2.5 text-right">Unit Price</th>
                        <th className="p-2.5 pr-3 text-right">Line Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {loadingDetails && (
                        <tr>
                          <td colSpan={5} className="p-4 text-center text-slate-500">
                            <Loader2 className="w-4 h-4 animate-spin inline-block mr-1.5 text-[#0E5530]" />
                            Loading bill line items...
                          </td>
                        </tr>
                      )}
                      {items.length === 0 && !loadingDetails && (
                        <tr>
                          <td colSpan={5} className="p-4 text-center text-slate-400 italic">
                            No item line records found for this bill.
                          </td>
                        </tr>
                      )}
                      {items.map((item) => (
                        <tr key={item.id}>
                          <td className="p-2.5 pl-3">
                            <p className="font-medium text-slate-900">{item.product?.name || 'Product'}</p>
                            <span className="text-[10px] font-mono text-slate-400">{item.product?.sku || ''}</span>
                          </td>
                          <td className="p-2.5 text-center text-slate-500">{item.product?.unit || 'Unit'}</td>
                          <td className="p-2.5 text-center font-bold text-slate-900">
                            {item.quantity}
                            {item.freeQuantity > 0 && (
                              <span className="block text-[10px] font-semibold text-emerald-600">
                                +{item.freeQuantity} Free
                              </span>
                            )}
                          </td>
                          <td className="p-2.5 text-right font-mono text-slate-600">
                            {formatMoney(item.unitPrice)}
                            {item.discountAmount !== undefined && item.discountAmount > 0 && (
                              <span className="block text-[10px] text-amber-600">
                                -{formatMoney(item.discountAmount)} {item.discountPercent ? `(${item.discountPercent}%)` : ''}
                              </span>
                            )}
                          </td>
                          <td className="p-2.5 pr-3 text-right font-bold text-slate-900 font-mono">
                            {formatMoney(item.lineTotal)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Returned & Damaged Items Table (A4) */}
              {returns && returns.length > 0 && (
                <div className="border border-amber-200/80 rounded-xl overflow-x-auto bg-amber-50/20">
                  <div className="px-3 py-2 bg-amber-50/80 border-b border-amber-200/80 text-[10px] font-bold text-amber-900 uppercase tracking-wider flex items-center justify-between">
                    <span>Customer Returned & Damaged Items (Credit Deductions)</span>
                    <span className="font-mono text-rose-600 font-bold">
                      Total Return Deductions: -{formatMoney(activeOrder.returnAmount || returns.reduce((a, b) => a + b.total, 0))}
                    </span>
                  </div>
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-amber-100/40 text-slate-500 text-[10px] font-semibold uppercase tracking-wider">
                      <tr>
                        <th className="p-2 pl-3">Condition</th>
                        <th className="p-2">Product Name</th>
                        <th className="p-2 text-center">Returned Qty</th>
                        <th className="p-2 text-right">Credit Rate</th>
                        <th className="p-2 pr-3 text-right">Line Credit</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-amber-100/60">
                      {returns.map((ret) => (
                        <tr key={ret.id}>
                          <td className="p-2 pl-3">
                            <span className={`px-2 py-0.5 rounded-md text-[9px] font-bold ${
                              ret.returnType === 'DAMAGE'
                                ? 'bg-rose-100 text-rose-800 border border-rose-200/80'
                                : 'bg-emerald-100 text-emerald-800 border border-emerald-200/80'
                            }`}>
                              {ret.returnType === 'DAMAGE' ? '💥 Damaged / Expired' : '✨ Good Resellable'}
                            </span>
                          </td>
                          <td className="p-2">
                            <p className="font-medium text-slate-900">{ret.product?.name || 'Product'}</p>
                            {ret.reason && (
                              <span className="text-[10px] text-slate-500 italic block">Reason: {ret.reason}</span>
                            )}
                          </td>
                          <td className="p-2 text-center font-bold text-slate-900">{ret.quantity}</td>
                          <td className="p-2 text-right font-mono text-slate-600">{formatMoney(ret.unitPrice)}</td>
                          <td className="p-2 pr-3 text-right font-bold text-rose-600 font-mono">
                            -{formatMoney(ret.total)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Totals Breakdown */}
              <div className="flex justify-end pt-1">
                <div className="w-full sm:w-64 space-y-1.5 text-xs">
                  <div className="flex justify-between text-slate-600">
                    <span>Subtotal:</span>
                    <span className="font-medium text-slate-900 font-mono">{formatMoney(activeOrder.subtotal || 0)}</span>
                  </div>
                  {items.some((i) => (i.freeQuantity || 0) > 0) && (
                    <div className="flex justify-between text-emerald-700 font-medium">
                      <span>Promotional Units:</span>
                      <span className="font-mono">
                        {items.reduce((acc, i) => acc + (i.freeQuantity || 0), 0)} Free
                      </span>
                    </div>
                  )}
                  {(activeOrder.discountAmount || 0) > 0 && (
                    <div className="flex justify-between text-emerald-600 font-medium">
                      <span>Discount:</span>
                      <span className="font-mono">-{formatMoney(activeOrder.discountAmount)}</span>
                    </div>
                  )}
                  {activeOrder.returnAmount !== undefined && activeOrder.returnAmount > 0 && (
                    <div className="flex justify-between text-rose-600 font-medium">
                      <span>Returns / Damages:</span>
                      <span className="font-mono">-{formatMoney(activeOrder.returnAmount)}</span>
                    </div>
                  )}
                  {activeOrder.appliedCreditAmount !== undefined && activeOrder.appliedCreditAmount > 0 && (
                    <div className="flex justify-between text-amber-700 font-medium">
                      <span>Prior Return Credit Applied:</span>
                      <span className="font-mono">-{formatMoney(activeOrder.appliedCreditAmount)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-sm font-bold text-slate-900 border-t border-slate-200 pt-1.5">
                    <span>Net Total:</span>
                    <span className="font-mono text-blue-600">{formatMoney(activeOrder.netTotal || 0)}</span>
                  </div>
                  <div className="flex justify-between text-slate-600">
                    <span>Cash Paid:</span>
                    <span className="font-mono font-bold text-emerald-600">{formatMoney(activeOrder.cashReceived || 0)}</span>
                  </div>
                  {(activeOrder.netTotal || 0) - (activeOrder.cashReceived || 0) > 0 && (
                    <div className="flex justify-between text-rose-600 font-bold">
                      <span>Credit Balance:</span>
                      <span className="font-mono">{formatMoney((activeOrder.netTotal || 0) - (activeOrder.cashReceived || 0))}</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Policy / Terms Notice */}
              {companySettings?.invoiceFooterNote && (
                <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-200/80 text-[10px] text-slate-500 text-center italic">
                  {companySettings.invoiceFooterNote}
                </div>
              )}

              {/* Signatures */}
              <div className="pt-4 grid grid-cols-2 gap-6 border-t border-slate-200 text-xs text-slate-400">
                <div>
                  <p className="font-semibold text-slate-600 mb-4">Delivered By:</p>
                  <div className="border-b border-dashed border-slate-300 w-40"></div>
                  <p className="mt-1 text-[10px]">{lorry ? `${lorry.driverName} (${lorry.vehicleNumber})` : 'Warehouse Dispatch'}</p>
                </div>
                <div className="text-right">
                  <p className="font-semibold text-slate-600 mb-4">Received By:</p>
                  <div className="border-b border-dashed border-slate-300 w-40 ml-auto"></div>
                  <p className="mt-1 text-[10px]">Authorized Shop Stamp & Sign</p>
                </div>
              </div>

              {/* Powered By Footer */}
              <div className="pt-3 border-t border-slate-200 flex flex-col sm:flex-row items-center justify-between text-[11px] text-slate-500 font-mono">
                <span className="font-semibold">Powered By J&amp;co. Software Solution</span>
                <span>+94 77 065 4279</span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Bluetooth Printer Device Picker Modal */}
      <BluetoothPrinterModal
        isOpen={showBtPicker}
        onClose={() => setShowBtPicker(false)}
        rawBytes={receiptBytes || undefined}
        onSelectAndPrint={async (address) => {
          if (!activeOrder) return;
          const res = await printToBluetoothThermalPrinter(
            activeOrder,
            companySettings,
            undefined,
            address
          );
          if (!res.success) {
            throw new Error(res.message);
          }
          setBtSuccess(true);
          setTimeout(() => setBtSuccess(false), 3000);
        }}
      />
    </div>
  );
};
