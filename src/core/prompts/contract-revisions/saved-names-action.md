# Firstmate saves optional names when asked

The approved saved names plan (INA2-4, part saved-names) adds Settings → General's optional Names row; the first mate changes the same setting through one new catalog action (`docs/saved-names.md`).
`app_change` gains the asked action `saved-names`, whose value is a partial patch of `captain`, `firstMate`, `crewmate` and `crewTogether`: a string sets that role's name, null or a blank clears it to the local default, an omitted field keeps its saved value, and at least one field must be given.
The action sends the same validated request the Settings controls send, so a refusal keeps every prior name and the same home record stays shared across computers, phones and views.
The action line says to change only the fields the captain asked for, and the first mate learns the action and its value schema from `app_state`.
No core prompt sentence or existing action changed.
The new action name costs the fixed part about 4 tokens by the app's count; with it the first mate core reads 21,852 tokens against the 21,820 budget, so a trim of the fixed part is due on the main prompt-budget check.
