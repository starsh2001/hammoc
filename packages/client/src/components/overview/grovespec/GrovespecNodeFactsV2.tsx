/**
 * GrovespecNodeFactsV2 - what format 2 (GroveSpec 1.0) records about one node,
 * above its task-file body in the tree card's focus view.
 *
 * A format-2 node has no gates of its own: its status is a RECORD the runtime
 * writes from the work package that builds it, so the useful facts are that
 * record, the package that holds the node (and its file), whether its code
 * moved outside a GroveSpec step (drift — the next plan aligns it), what it
 * depends on and whether those are built yet, and where the node came from.
 * Every value comes from the polled status response; the only actions open a
 * file. Observe/navigate only, like every GroveSpec card.
 */

import { useTranslation } from 'react-i18next';
import { AlertTriangle, Package } from 'lucide-react';
import type { GrovespecStatusResponseV2, GrovespecTreeNode } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import { getGrovespecStatusPresentation } from '../../../utils/grovespecPresentation.js';
import type { GrovespecTreeMeta } from '../../../utils/grovespecTree.js';
import { GrovespecPackageStatusChip } from './GrovespecPackagesCard.js';

interface GrovespecNodeFactsV2Props {
  node: GrovespecTreeNode;
  data: GrovespecStatusResponseV2;
  /** The tree card's meta — resolves the dependencies' names and records. */
  meta: GrovespecTreeMeta;
  projectSlug: string;
}

function FactRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <dt className="text-gray-500 dark:text-gray-400 flex-shrink-0">{label}</dt>
      <dd className="min-w-0 text-gray-700 dark:text-gray-200">{children}</dd>
    </div>
  );
}

export function GrovespecNodeFactsV2({ node, data, meta, projectSlug }: GrovespecNodeFactsV2Props) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const presentation = getGrovespecStatusPresentation(node.status, '2');
  const k = (key: string) => `overview.grovespecNodeV2.${key}`;
  const pkg = node.package ? data.packages.find((p) => p.id === node.package) : undefined;

  return (
    <dl className="space-y-1.5 text-xs" data-testid="grovespec-node-facts">
      <FactRow label={t(k('status'))}>
        <span className={`px-2 py-0.5 rounded-full ${presentation.pill}`}>
          {presentation.known ? t(presentation.labelKey) : (node.status ?? t(presentation.labelKey))}
        </span>
      </FactRow>

      {/* The package that holds the node — the open one, else the first planned one. */}
      <FactRow label={t(k('package'))}>
        {node.package ? (
          <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <Package className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400 flex-shrink-0" aria-hidden="true" />
            <span className="font-mono">{node.package}</span>
            {pkg?.title && <span>{pkg.title}</span>}
            {pkg && <GrovespecPackageStatusChip status={pkg.status} />}
            {pkg && (
              <button
                type="button"
                onClick={() => openFile(projectSlug, pkg.filePath)}
                title={pkg.filePath}
                className="font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer break-all"
              >
                {pkg.filePath}
              </button>
            )}
          </span>
        ) : node.status === 'planned' ? (
          <span className="text-gray-500 dark:text-gray-400">{t(k('noPackagePlanned'))}</span>
        ) : (
          <span className="text-gray-500 dark:text-gray-400">{t(k('noPackage'))}</span>
        )}
      </FactRow>

      {node.drift && (
        <p className="flex items-start gap-1.5 text-amber-700 dark:text-amber-300" data-testid="grovespec-node-drift">
          <AlertTriangle className="w-3.5 h-3.5 mt-px flex-shrink-0" aria-hidden="true" />
          <span>{t(k('drift'))}</span>
        </p>
      )}

      {/* Dependencies — each with its own record, so an unbuilt one reads as the wait it is. */}
      {node.blockedBy.length > 0 && (
        <FactRow label={t(k('dependsOn'))}>
          <span className="inline-flex flex-wrap gap-x-3 gap-y-0.5">
            {node.blockedBy.map((id, i) => {
              const target = meta.byId.get(id)?.node;
              const built = target?.status === 'built';
              return (
                <span key={`${id}-${i}`} className={built ? '' : 'text-amber-700 dark:text-amber-300'}>
                  <span className="font-mono">{id}</span>
                  {target && target.name !== id && <span> {target.name}</span>}
                  {' · '}
                  {target === undefined
                    ? t(k('dependencyMissing'))
                    : built
                      ? t('overview.grovespecRecord.built')
                      : t(k('dependencyNotBuilt'))}
                </span>
              );
            })}
          </span>
        </FactRow>
      )}

      {(node.role !== undefined || node.origin === 'mapped') && (
        <FactRow label={t(k('kind'))}>
          {[
            node.role === 'skeleton' ? t(k('roleSkeleton')) : node.role === 'feature' ? t(k('roleFeature')) : null,
            node.origin === 'mapped' ? t(k('originMapped')) : null,
          ]
            .filter((part): part is string => part !== null)
            .join(' · ')}
        </FactRow>
      )}
      {/* The node's own file opens from the file icon on the focus header — no second way to it here. */}
    </dl>
  );
}
