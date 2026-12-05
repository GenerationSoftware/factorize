import { Input, Label } from "../../shared/ui";

export function PermissionPicker({ options, selected, onChange, disabled }: {
  options: { scope: string; label: string }[];
  selected: string[];
  onChange: (scopes: string[]) => void;
  disabled?: boolean;
}) {
  return <fieldset className="grid gap-2" disabled={disabled}>
    <legend>Permissions</legend>
    <p className="mb-2 text-sm">Permissions are independent. Write access does not include read access. Using an integration through the API proxy also requires proxy:use.</p>
    {options.map(({ scope, label }) => <Label key={scope}>
      <Input type="checkbox" checked={selected.includes(scope)} onChange={event =>
        onChange(event.currentTarget.checked ? [...selected, scope] : selected.filter(value => value !== scope))} />
      {label}
    </Label>)}
  </fieldset>;
}
