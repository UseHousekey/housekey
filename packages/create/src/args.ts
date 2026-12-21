import { CreateError } from './errors.js';

export interface Options {
  folder?: string;
  /** `true` or `false` when given on the command line; otherwise asked, or `--yes` decides. */
  install?: boolean;
  git?: boolean;
  /** Answer every question with its default instead of asking. */
  yes: boolean;
  /** A starter folder or `.tar.gz` file to use instead of the download. */
  template?: string;
  help: boolean;
  version: boolean;
}

export const USAGE = `Usage: npm create @housekey@latest <folder> [-- options]

Creates a new Housekey instance from the starter in <folder>, which must not exist yet or be empty.

Options:
  --install, --no-install   run npm install afterwards, or don't (asked when not given)
  --git, --no-git           run git init afterwards, or don't (asked when not given)
  -y, --yes                 don't ask: install and git init unless --no-install or --no-git
  --template <path>         use a starter folder or .tar.gz file instead of downloading it
  -h, --help                show this help
  -v, --version             show the version

With npm create, put options after "--", for example:
  npm create @housekey@latest my-housekey -- --yes`;

/** The options from the command line; a `CreateError` for anything it doesn't understand. */
export function parseArgs(argv: string[]): Options {
  const options: Options = { yes: false, help: false, version: false };
  const folders: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const noValue = () => {
      if (inline !== undefined) throw new CreateError(`${flag} takes no value`);
    };
    switch (flag) {
      case '--install':
      case '--no-install':
        noValue();
        options.install = flag === '--install';
        break;
      case '--git':
      case '--no-git':
        noValue();
        options.git = flag === '--git';
        break;
      case '-y':
      case '--yes':
        noValue();
        options.yes = true;
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '-v':
      case '--version':
        options.version = true;
        break;
      case '--template': {
        const value = inline ?? argv[++i];
        if (!value || (inline === undefined && value.startsWith('-'))) throw new CreateError('--template needs a folder or a .tar.gz file');
        options.template = value;
        break;
      }
      case '--':
        folders.push(...argv.slice(i + 1));
        i = argv.length;
        break;
      default:
        if (arg.startsWith('-')) throw new CreateError(`Unknown option ${flag}`);
        folders.push(arg);
    }
  }
  if (folders.length > 1) throw new CreateError(`Give one folder, not ${folders.length} (${folders.join(', ')})`);
  if (folders[0] !== undefined) options.folder = folders[0];
  return options;
}
