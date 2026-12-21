export interface Secret {
  name: string;
  /** What the value is, for the next steps. */
  what: string;
}

/** A template known by name, downloaded from its repository at the tag of its package's latest release. */
export interface NamedTemplate {
  /** What follows `--template`. */
  name: string;
  /** Lower case with its article, as it reads mid-sentence: "the Home Assistant template". */
  label: string;
  /** One line for `--help`. */
  description: string;
  /** The npm package whose latest version picks the tag `v<version>`. */
  package: string;
  /** `owner/name` on GitHub; archives are only taken from its codeload path. */
  repository: string;
  /** The folder of the repository that holds the instance. */
  folder: string;
  /**
   * One-line descriptions for secrets the template's `.dev.vars.example` lists. The names shown in the next steps
   * come from that file, so they can't drift from the template; a name not described here points to its README.
   */
  secrets: Secret[];
}

export const TEMPLATES: readonly NamedTemplate[] = [
  {
    name: 'home-assistant',
    label: 'the Home Assistant template',
    description: 'the starter with the Home Assistant module and a home app',
    package: '@housekey/home-assistant',
    repository: 'UseHousekey/housekey-home-assistant',
    folder: 'template',
    secrets: [
      { name: 'HOMEASSISTANT_URL', what: "your Home Assistant's address; on Cloudflare one reachable from the internet" },
      { name: 'HOMEASSISTANT_TOKEN', what: 'a long-lived access token from Home Assistant' },
      { name: 'HOMEASSISTANT_NOTIFY_SECRET', what: 'optional: a random value of 32 or more characters, only for notifications' },
    ],
  },
];

/** How to get a named template without the download, a clause starting with "or". */
export function cloneInstead(template: NamedTemplate): string {
  return `or clone github.com/${template.repository} and use --template <clone>/${template.folder}`;
}

/** The named template for a `--template` value, or `undefined` when the value is a path. */
export function namedTemplate(value: string): NamedTemplate | undefined {
  return TEMPLATES.find((template) => template.name === value);
}
