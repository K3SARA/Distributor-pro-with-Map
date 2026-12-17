import React, { useState, useEffect } from 'react';
import { X, Check, MapPin, Crosshair } from 'lucide-react';
import { Customer, Route } from '../types';
import { CustomerService, RouteService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';

interface CustomerModalProps {
  customer: Customer | null;
  isOpen: boolean;
  onClose: () => void;
  onSaved: (customer?: Customer) => void;
  defaultRouteId?: string;
}

export const CustomerModal: React.FC<CustomerModalProps> = ({
  customer,
  isOpen,
  onClose,
  onSaved,
  defaultRouteId
}) => {
  const { currencyConfig } = useCurrency();
  const [routes, setRoutes] = useState<Route[]>([]);
  const [formData, setFormData] = useState({
    name: '',
    companyName: '',
    phone: '',
    deliveryAddress: '',
    city: '',
    routeId: defaultRouteId || '',
    pricingTier: 'STANDARD',
    discountPercentage: '0',
    creditLimit: '50000',
    latitude: '',
    longitude: ''
  });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [locating, setLocating] = useState(false);
  const [showMore, setShowMore] = useState(false);

  useEffect(() => {
    if (isOpen) {
      RouteService.getAll().then(setRoutes).catch(() => {});
    }
  }, [isOpen]);

  useEffect(() => {
    if (customer) {
      setFormData({
        name: customer.name,
        companyName: customer.companyName || '',
        phone: customer.phone,
        deliveryAddress: customer.deliveryAddress,
        city: customer.city === 'Local' ? '' : customer.city,
        routeId: customer.routeId || defaultRouteId || '',
        pricingTier: customer.pricingTier,
        discountPercentage: customer.discountPercentage.toString(),
        creditLimit: customer.creditLimit.toString(),
        latitude: customer.latitude != null ? customer.latitude.toString() : '',
        longitude: customer.longitude != null ? customer.longitude.toString() : ''
      });
    } else {
      setFormData({
        name: '',
        companyName: '',
        phone: '',
        deliveryAddress: '',
        city: '',
        routeId: defaultRouteId || '',
        pricingTier: 'STANDARD',
        discountPercentage: '0',
        creditLimit: '50000',
        latitude: '',
        longitude: ''
      });
    }
    setError(null);
  }, [customer, isOpen, defaultRouteId]);

  const handleGetCurrentLocation = () => {
    if (!navigator.geolocation) {
      alert('This device cannot find its location.');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      pos => {
        setFormData(prev => ({
          ...prev,
          latitude: pos.coords.latitude.toFixed(6),
          longitude: pos.coords.longitude.toFixed(6)
        }));
        setLocating(false);
      },
      err => {
        console.warn('Geolocation error:', err);
        alert('Could not find your location. Turn on location (GPS) and allow it for this app, then try again.');
        setLocating(false);
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  };

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.name || !formData.phone || !formData.deliveryAddress) {
      setError('Please fill in the shop name, phone and address.');
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const latVal = formData.latitude.trim() !== '' ? parseFloat(formData.latitude) : null;
      const lngVal = formData.longitude.trim() !== '' ? parseFloat(formData.longitude) : null;

      let savedCust: Customer;
      if (customer) {
        savedCust = await CustomerService.update(customer.id, {
          name: formData.name,
          companyName: formData.companyName || null,
          phone: formData.phone,
          deliveryAddress: formData.deliveryAddress,
          city: formData.city,
          routeId: formData.routeId || null,
          pricingTier: formData.pricingTier as any,
          discountPercentage: parseFloat(formData.discountPercentage || '0'),
          creditLimit: parseFloat(formData.creditLimit || '50000'),
          latitude: latVal,
          longitude: lngVal
        });
      } else {
        savedCust = await CustomerService.create({
          name: formData.name,
          companyName: formData.companyName || null,
          phone: formData.phone,
          deliveryAddress: formData.deliveryAddress,
          city: formData.city,
          routeId: formData.routeId || null,
          pricingTier: formData.pricingTier as any,
          discountPercentage: parseFloat(formData.discountPercentage || '0'),
          creditLimit: parseFloat(formData.creditLimit || '50000'),
          latitude: latVal,
          longitude: lngVal
        });
      }
      onSaved(savedCust);
      onClose();
    } catch (err: any) {
      setError(err.response?.data?.error || 'Could not save the shop. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4">
      <div className="bg-white rounded-2xl sm:rounded-3xl shadow-2xl max-w-lg w-full max-h-[92vh] flex flex-col overflow-hidden">
        <div className="px-5 sm:px-7 py-4 sm:py-5 border-b border-slate-100 flex items-center justify-between shrink-0">
          <h3 className="text-base sm:text-lg font-semibold text-slate-900">
            {customer ? 'Edit shop' : 'Add a new shop'}
          </h3>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-600 rounded-xl hover:bg-slate-100 transition"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {error && (
          <div className="bg-rose-50 text-rose-700 text-xs px-5 sm:px-7 py-2.5 font-medium border-b border-rose-100 shrink-0">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="p-5 sm:p-7 space-y-3.5 sm:space-y-4 overflow-y-auto">
          <div>
            <label className="text-xs font-bold text-black block mb-1">
              Shop name *
            </label>
            <input
              type="text"
              required
              value={formData.name}
              onChange={e => setFormData({ ...formData, name: e.target.value })}
              placeholder="e.g. Lucky Stores"
              className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-bold text-black block mb-1">
                Business name (if different)
              </label>
              <input
                type="text"
                value={formData.companyName}
                onChange={e => setFormData({ ...formData, companyName: e.target.value })}
                placeholder="Optional"
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
              />
            </div>
            <div>
              <label className="text-xs font-bold text-black block mb-1">
                Phone *
              </label>
              <input
                type="tel"
                inputMode="tel"
                required
                value={formData.phone}
                onChange={e => setFormData({ ...formData, phone: e.target.value })}
                placeholder="077 123 4567"
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
              />
            </div>
          </div>

          <div>
            <label className="text-xs font-bold text-black block mb-1">
              Address *
            </label>
            <input
              type="text"
              required
              value={formData.deliveryAddress}
              onChange={e => setFormData({ ...formData, deliveryAddress: e.target.value })}
              placeholder="e.g. 448 Galle Road, Colombo 03"
              className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-bold text-black block mb-1">
                Town
              </label>
              <input
                type="text"
                value={formData.city}
                onChange={e => setFormData({ ...formData, city: e.target.value })}
                placeholder="e.g. Galle"
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
              />
            </div>
            <div>
              <label className="text-xs font-bold text-black block mb-1">
                Route
              </label>
              <select
                value={formData.routeId}
                onChange={e => setFormData({ ...formData, routeId: e.target.value })}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
              >
                <option value="">No route yet</option>
                {routes.map(r => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* GPS Coordinates & Geolocation */}
          <div className="bg-slate-50/80 p-3.5 rounded-2xl border border-slate-200/80 space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-bold text-black flex items-center gap-1.5">
                <MapPin className="w-3.5 h-3.5 text-blue-600" />
                Shop location on the map
              </label>

              <button
                type="button"
                onClick={handleGetCurrentLocation}
                disabled={locating}
                className="text-xs font-bold text-blue-600 hover:text-blue-800 bg-white px-2.5 py-1 rounded-lg border border-slate-200 shadow-2xs hover:bg-blue-50 transition flex items-center gap-1"
              >
                <Crosshair className={`w-3 h-3 ${locating ? 'animate-spin text-blue-600' : ''}`} />
                {locating ? 'Finding you…' : 'Use my current location'}
              </button>
            </div>
            <p className="text-xs text-slate-600">
              {formData.latitude && formData.longitude
                ? 'Saved. Reps will see this shop on the map.'
                : 'Not saved yet. Stand at the shop and tap the button.'}
            </p>

            <div className={`grid grid-cols-2 gap-2.5 ${showMore ? '' : 'hidden'}`}>
              <div>
                <input
                  type="text"
                  placeholder="Latitude (e.g. 7.2558)"
                  value={formData.latitude}
                  onChange={e => setFormData({ ...formData, latitude: e.target.value })}
                  className="w-full bg-white border border-slate-200 rounded-xl px-3 py-1.5 text-xs font-mono font-medium text-slate-800 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
                />
              </div>
              <div>
                <input
                  type="text"
                  placeholder="Longitude (e.g. 80.5284)"
                  value={formData.longitude}
                  onChange={e => setFormData({ ...formData, longitude: e.target.value })}
                  className="w-full bg-white border border-slate-200 rounded-xl px-3 py-1.5 text-xs font-mono font-medium text-slate-800 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
                />
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowMore(v => !v)}
            className="text-sm font-semibold text-[#0E5530] hover:underline"
          >
            {showMore ? 'Hide extra options' : 'More options (price group, discount, credit limit, map numbers)'}
          </button>

          <div className={`grid grid-cols-3 gap-3 ${showMore ? '' : 'hidden'}`}>
            <div>
              <label className="text-xs font-bold text-black block mb-1">
                Price group
              </label>
              <select
                value={formData.pricingTier}
                onChange={e => {
                  const tier = e.target.value;
                  let defaultDiscount = '0';
                  if (tier === 'WHOLESALE') defaultDiscount = '10';
                  if (tier === 'VIP') defaultDiscount = '15';
                  setFormData({ ...formData, pricingTier: tier, discountPercentage: defaultDiscount });
                }}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
              >
                <option value="STANDARD">Standard</option>
                <option value="WHOLESALE">Wholesale (10%)</option>
                <option value="VIP">VIP (15%)</option>
              </select>
            </div>
            <div>
              <label className="text-xs font-bold text-black block mb-1">
                Discount (%)
              </label>
              <input
                type="number"
                step="0.5"
                value={formData.discountPercentage}
                onChange={e => setFormData({ ...formData, discountPercentage: e.target.value })}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
              />
            </div>
            <div>
              <label className="text-xs font-bold text-black block mb-1">
                Credit limit ({currencyConfig.symbol})
              </label>
              <input
                type="number"
                value={formData.creditLimit}
                onChange={e => setFormData({ ...formData, creditLimit: e.target.value })}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0071E3]"
              />
            </div>
          </div>

          <div className="flex justify-end gap-3 pt-4 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2.5 rounded-xl text-sm font-medium text-slate-600 hover:bg-slate-100 transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="px-6 py-2.5 bg-[#0E5530] hover:bg-[#0A4225] text-white rounded-xl text-sm font-semibold shadow-sm transition flex items-center gap-1.5"
            >
              <Check className="w-4 h-4" /> {loading ? 'Saving…' : 'Save shop'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
