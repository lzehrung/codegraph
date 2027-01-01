/** The two calls export the same output. Ordering one call reads only its named output. */
export const TERRAFORM_DEPENDENCY = {
  sources: {
    "main.tf":
      'module "left" { source = "./left" }\nmodule "right" { source = "./right" }\nresource "terraform_data" "use" { depends_on = [module.left.id, module.right] }\n',
    "left/main.tf": 'output "id" { value = 1 }\n',
    "right/main.tf": 'output "id" { value = 2 }\n',
  },
  use: { file: "main.tf", token: "id" },
  left: { file: "left/main.tf", token: "id" },
  right: { file: "right/main.tf", token: "id" },
};
