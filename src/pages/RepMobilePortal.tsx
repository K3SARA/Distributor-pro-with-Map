import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { User, Order, SalesMethod } from '../types';
import { RepBilling } from './RepBilling';
import { RepPreOrder } from './RepPreOrder';
import { InvoiceModal } from '../components/InvoiceModal';
import { SalesMethodService } from '../services/api';

interface RepMobilePortalProps {
  user: User;
  onLogout: () => void;
}

const METHOD_CACHE_KEY = 'ms_rep_sales_method';

export const RepMobilePortal: React.FC<RepMobilePortalProps> = ({ user, onLogout }) => {
  const [activeInvoiceOrder, setActiveInvoiceOrder] = useState<Order | null>(null);
  // The distributor's selling method decides the screens. The last answer is kept so the
  // app still opens the right screens when offline.
  const [method, setMethod] = useState<SalesMethod | null>(
    () => (localStorage.getItem(`${METHOD_CACHE_KEY}:${user.id}`) as SalesMethod | null) || null
  );

  useEffect(() => {
    SalesMethodService.get()
      .then(m => {
        setMethod(m);
        localStorage.setItem(`${METHOD_CACHE_KEY}:${user.id}`, m);
      })
      .catch(() => setMethod(prev => prev || 'ON_DELIVERY'));
  }, [user.id]);

  if (!method) {
    return (
      <div className="min-h-screen w-screen flex items-center justify-center bg-[#F1F3F6]">
        <Loader2 className="w-6 h-6 animate-spin text-[#0E5530]" />
      </div>
    );
  }

  if (method === 'PRE_ORDER') {
    return <RepPreOrder user={user} onLogout={onLogout} />;
  }

  return (
    <div className="min-h-screen w-screen flex flex-col bg-[#F8FAFC] text-[#0F172A] overflow-x-hidden">
      <RepBilling
        user={user}
        onLogout={onLogout}
        initialLorryId={user.lorryId || undefined}
        onViewInvoice={order => setActiveInvoiceOrder(order)}
      />

      {activeInvoiceOrder && (
        <InvoiceModal
          order={activeInvoiceOrder}
          onClose={() => setActiveInvoiceOrder(null)}
          defaultFormat="80mm"
        />
      )}
    </div>
  );
};
