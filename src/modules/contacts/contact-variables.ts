/** Values a text can use for a contact: {{name}}, {{phone}}, {{city}}, {{contact.city}}, ... */
export function contactVariables(contact: {
  name: string | null;
  external_id: string | null;
  attributes: Record<string, unknown> | null;
}): Record<string, unknown> {
  const attributes = contact.attributes ?? {};
  const name = contact.name || "";
  const phone = contact.external_id || "";
  const email = attributes.email || "";
  return {
    name,
    phone,
    email,
    ...attributes,
    contact: { name, external_id: phone, phone, email, tags: attributes.tags || [], attributes, ...attributes },
  };
}
