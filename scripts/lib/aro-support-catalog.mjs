/**
 * Parse ARO supported VM sizes from the public Microsoft Learn support policy page.
 * @see https://learn.microsoft.com/en-us/azure/openshift/support-policies-v4#supported-virtual-machine-sizes
 */

export const ARO_SUPPORT_POLICY_URL =
  "https://learn.microsoft.com/en-us/azure/openshift/support-policies-v4";

const PAT_4COL =
  /<td[^>]*>([^<]*)<\/td>\s*<td[^>]*>(Standard_[^<]+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<td[^>]*>(\d+)<\/td>/gi;
const PAT_3COL =
  /<td[^>]*>(Standard_[^<]+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<td[^>]*>(\d+)<\/td>/gi;

function extractSection(html, startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  if (start < 0) {
    return "";
  }
  const end = endMarker ? html.indexOf(endMarker, start + startMarker.length) : html.length;
  return html.slice(start, end < 0 ? html.length : end);
}

function rowsFromSection(sectionHtml) {
  const found = new Map();
  for (const match of sectionHtml.matchAll(PAT_4COL)) {
    const name = match[2].trim();
    found.set(name, { vcpus: Number(match[3]), memoryGiB: Number(match[4]) });
  }
  for (const match of sectionHtml.matchAll(PAT_3COL)) {
    const name = match[1].trim();
    if (!found.has(name)) {
      found.set(name, { vcpus: Number(match[2]), memoryGiB: Number(match[3]) });
    }
  }
  return found;
}

/**
 * @returns {Promise<{ generated_at: string, source: string, instances: Array<{ name: string, vcpus: number, memoryGiB: number, worker: boolean, controlPlane: boolean }> }>}
 */
export async function loadAroSupportCatalog() {
  const response = await fetch(ARO_SUPPORT_POLICY_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch ARO support policy: ${response.status}`);
  }
  const html = await response.text();

  const controlHtml = extractSection(html, "Control plane nodes", "Worker nodes");
  const workerHtml = extractSection(html, "Worker nodes", "Regionally available");

  const controlRows = rowsFromSection(controlHtml);
  const workerRows = rowsFromSection(workerHtml);

  if (!workerRows.size) {
    throw new Error("Support policy parse failed: no worker VM sizes found");
  }

  const names = new Set([...controlRows.keys(), ...workerRows.keys()]);
  const instances = [...names]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const spec = workerRows.get(name) ?? controlRows.get(name);
      return {
        name,
        vcpus: spec.vcpus,
        memoryGiB: spec.memoryGiB,
        worker: workerRows.has(name),
        controlPlane: controlRows.has(name)
      };
    });

  return {
    generated_at: new Date().toISOString(),
    source: `${ARO_SUPPORT_POLICY_URL}#supported-virtual-machine-sizes`,
    instances
  };
}