'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { cn } from '@/lib/cn';
import { isNavItemActive } from '@/lib/nav-active';
import { CompanySwitcher } from './CompanySwitcher';
import {
  LayoutDashboard,
  FileText,
  Receipt,
  Building2,
  Landmark,
  Wallet,
  BookOpen,
  BarChart3,
  Scale,
  Users,
  Settings,
  Shield,
  ShieldCheck,
  Briefcase,
  Target,
  ArrowLeftRight,
  CircleHelp,
  CircleDollarSign,
  Factory,
  HeartPulse,
  KeyRound,
  Camera,
  Calculator,
  Sparkles,
  FileCheck2,
  ChevronDown,
  ChevronRight,
  Repeat,
  type LucideIcon,
} from 'lucide-react';

interface RailProps {
  companyName: string;
  companyPlan: string;
  companyId: string | null;
  userName: string;
  userEmail: string;
  className?: string;
  /** Calculator panel (Phase 1, item 5): the button toggles the floating panel rendered by AppShell. */
  calculatorOpen?: boolean;
  onCalculatorToggle?: () => void;
}

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
}

interface NavSection {
  id: string;
  label: string;
  items: NavItem[];
}

const navSections: NavSection[] = [
  {
    id: 'overview',
    label: 'Overview',
    items: [
      { href: '/dashboard',            label: 'Dashboard',      icon: LayoutDashboard },
      { href: '/reports/books-health', label: 'Books Health',   icon: HeartPulse },
      { href: '/reports/ask-books',    label: 'Ask Your Books', icon: Sparkles },
    ],
  },
  {
    id: 'money',
    label: 'Money In & Out',
    items: [
      { href: '/invoices',  label: 'Sales & Invoices', icon: FileText },
      { href: '/expenses',  label: 'Expenses',         icon: Receipt },
      { href: '/receipts',  label: 'Receipts',         icon: Camera },
      { href: '/recurring', label: 'Recurring',        icon: Repeat },
      { href: '/contacts',  label: 'Contacts',         icon: Users },
    ],
  },
  {
    id: 'banking',
    label: 'Banking',
    items: [
      { href: '/banking',       label: 'Banking',    icon: Building2 },
      { href: '/banking/feeds', label: 'Bank Feeds', icon: Landmark },
    ],
  },
  {
    id: 'accounting',
    label: 'Accounting & Tax',
    items: [
      { href: '/journal',                label: 'Journal',           icon: FileText },
      { href: '/chart-of-accounts',      label: 'Chart of Accounts', icon: BookOpen },
      { href: '/reports',                label: 'Reports',           icon: BarChart3 },
      { href: '/reports/gst-hst-return', label: 'GST/HST Return',    icon: FileCheck2 },
      { href: '/loans',                  label: 'Loans',             icon: CircleDollarSign },
      { href: '/fixed-assets',           label: 'Fixed Assets',      icon: Factory },
      { href: '/budgets',                label: 'Budgets',           icon: Target },
      { href: '/payroll',                label: 'Payroll',           icon: Wallet },
    ],
  },
  {
    id: 'multi-entity',
    label: 'Multi-Entity',
    items: [
      { href: '/intercompany',         label: 'Related Parties', icon: ArrowLeftRight },
      { href: '/reports/consolidated', label: 'Consolidated',    icon: Scale },
    ],
  },
];

const settingsNavItems: NavItem[] = [
  { href: '/settings',                label: 'Company Settings', icon: Settings },
  { href: '/settings/tax',            label: 'Tax Setup',        icon: Receipt },
  { href: '/settings/categorization', label: 'Categorization',   icon: Shield },
  { href: '/settings/exchange-rates', label: 'FX Rates',         icon: ArrowLeftRight },
  { href: '/settings/period-close',   label: 'Period Close',     icon: Shield },
  { href: '/settings/audit-log',      label: 'Audit Log',        icon: FileText },
  { href: '/settings/developer',      label: 'Developer / API',  icon: KeyRound },
  { href: '/settings/security',       label: 'Security',         icon: ShieldCheck },
];

// Cache /api/platform/me per signed-in user key so route transitions do not
// re-issue a network probe on every page navigation.
const platformAdminCache = new Map<string, boolean>();

export function Rail({
  companyName,
  companyPlan: _companyPlan,
  companyId,
  userName,
  userEmail,
  className,
  calculatorOpen,
  onCalculatorToggle,
}: RailProps) {
  const pathname = usePathname();
  const { data: session } = useSession();
  const sessionUser = session?.user as { id?: string; email?: string | null; availableCompanies?: unknown[] } | undefined;
  const availableCompanies = sessionUser?.availableCompanies || [];
  const isAccountant = availableCompanies.length > 1;
  const userCacheKey = sessionUser?.id || sessionUser?.email || '';

  // Control Center link is visible ONLY to platform admins. The server is the
  // enforcement boundary (/api/platform/me returns 403 for everyone else,
  // including company owners/admins); this fetch is purely for visibility.
  const [isPlatformAdmin, setIsPlatformAdmin] = useState<boolean>(() =>
    userCacheKey ? (platformAdminCache.get(userCacheKey) ?? false) : false
  );

  useEffect(() => {
    if (!userCacheKey) {
      setIsPlatformAdmin(false);
      return;
    }
    const cached = platformAdminCache.get(userCacheKey);
    if (cached !== undefined) {
      setIsPlatformAdmin(cached);
      return;
    }
    let cancelled = false;
    fetch('/api/platform/me')
      .then((r) => {
        const ok = r.ok;
        platformAdminCache.set(userCacheKey, ok);
        if (!cancelled) setIsPlatformAdmin(ok);
      })
      .catch(() => {
        if (!cancelled) setIsPlatformAdmin(false);
      });
    return () => { cancelled = true; };
  }, [userCacheKey]);

  const isInSettings = Boolean(
    pathname && (pathname === '/settings' || pathname.startsWith('/settings/') || pathname.startsWith('/control-center'))
  );
  const [settingsOpen, setSettingsOpen] = useState<boolean>(isInSettings);

  useEffect(() => {
    if (isInSettings) setSettingsOpen(true);
  }, [isInSettings]);

  const allHrefs = useMemo(() => {
    const hrefs: string[] = [];
    for (const section of navSections) {
      for (const item of section.items) hrefs.push(item.href);
    }
    if (isAccountant) hrefs.push('/accountant');
    if (isPlatformAdmin) hrefs.push('/control-center');
    for (const item of settingsNavItems) hrefs.push(item.href);
    hrefs.push('/help');
    return hrefs;
  }, [isAccountant, isPlatformAdmin]);

  function renderLink(item: NavItem) {
    const Icon = item.icon;
    const isActive = isNavItemActive(pathname, item.href, allHrefs);
    return (
      <Link key={item.href} href={item.href} className={cn('nav-item', isActive && 'active')}>
        <Icon size={18} />
        <span>{item.label}</span>
      </Link>
    );
  }

  return (
    <aside className={cn('rail', className)}>
      <CompanySwitcher activeCompanyId={companyId} activeCompanyName={companyName} />

      <nav className="rail-nav" aria-label="Main navigation">
        {navSections.map((section) => {
          const items =
            section.id === 'multi-entity' && isAccountant
              ? [...section.items, { href: '/accountant', label: 'Accountant', icon: Briefcase }]
              : section.items;
          return (
            <div key={section.id} className="mb-1">
              <div className="rail-section-label">{section.label}</div>
              {items.map(renderLink)}
            </div>
          );
        })}

        <div style={{ height: 1, background: 'var(--side-border)', margin: '6px 8px' }} />

        {/* Collapsible Settings section (auto-expanded when on a /settings or /control-center route) */}
        <button
          type="button"
          onClick={() => setSettingsOpen((open) => !open)}
          className="rail-section-label w-full cursor-pointer hover:text-[var(--side-text)] transition-colors"
          aria-expanded={settingsOpen}
        >
          <span>Settings</span>
          {settingsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>

        {settingsOpen && (
          <div className="mb-1">
            {isPlatformAdmin && renderLink({ href: '/control-center', label: 'Control Center', icon: ShieldCheck })}
            {settingsNavItems.map(renderLink)}
          </div>
        )}
      </nav>

      {/* User footer (Sign Out lives in the Topbar account menu to avoid duplicate controls) */}
      <div className="s-foot">
        {onCalculatorToggle && (
          <button
            type="button"
            onClick={onCalculatorToggle}
            className={cn('nav-item', calculatorOpen && 'active')}
            style={{ width: '100%' }}
            aria-expanded={!!calculatorOpen}
          >
            <Calculator size={18} />
            <span>Calculator</span>
          </button>
        )}
        {renderLink({ href: '/help', label: 'Help Center', icon: CircleHelp })}
        <Link href="/settings" className="s-user" title="Account & Company Settings">
          <div className="av">{userName?.charAt(0) || '?'}</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="un truncate">{userName}</div>
            <div className="ue truncate">{userEmail}</div>
          </div>
        </Link>
      </div>
    </aside>
  );
}
