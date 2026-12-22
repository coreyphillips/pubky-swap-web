import { useLayoutEffect, useState } from 'react';
import { ChevronDown, Monitor, Moon, Sun } from 'lucide-react';

const choices = {
  light: { name: 'Light', Icon: Sun },
  dark: { name: 'Dark', Icon: Moon },
  system: { name: 'System', Icon: Monitor },
};
type Theme = keyof typeof choices;
const storageKey = 'pubky-swap:theme';

function preference(): Theme {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === 'system' || saved === 'dark' || saved === 'light') return saved;
  } catch {
    /* Storage can be unavailable for local files. */
  }
  return 'light';
}

export function ThemePicker() {
  const [theme, setTheme] = useState(preference);
  const { name, Icon } = choices[theme];

  useLayoutEffect(() => {
    const system = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const root = document.documentElement;
      root.dataset.theme = theme === 'system' ? (system.matches ? 'dark' : 'light') : theme;
      const color = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (color) color.content = getComputedStyle(root).getPropertyValue('--bg').trim();
    };
    apply();
    if (theme !== 'system') return;
    system.addEventListener('change', apply);
    return () => system.removeEventListener('change', apply);
  }, [theme]);

  function change(next: Theme) {
    setTheme(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      /* Keep the choice for this tab even if persistence is blocked. */
    }
  }

  return (
    <label className="theme-picker" title={'Theme · ' + name}>
      <Icon size={17} aria-hidden="true" />
      <span aria-hidden="true">{name}</span>
      <ChevronDown size={15} aria-hidden="true" />
      <select aria-label="Theme" value={theme} onChange={event => change(event.target.value as Theme)}>
        {Object.entries(choices).map(([value, option]) => (
          <option key={value} value={value}>
            {option.name}
          </option>
        ))}
      </select>
    </label>
  );
}
