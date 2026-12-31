/* Writes every statement that PostgreSQL has analyzed, with its tree, to the file named by TREE_FILE. */
#include "postgres.h"
#include "fmgr.h"
#include "nodes/nodes.h"
#include "parser/analyze.h"

PG_MODULE_MAGIC;

static post_parse_analyze_hook_type next_hook = NULL;

static void write_tree(ParseState *pstate, Query *query, JumbleState *jumble)
{
	const char *name = getenv("TREE_FILE");
	FILE *file = name && pstate->p_sourcetext ? fopen(name, "a") : NULL;

	if (file)
	{
		char *tree = nodeToStringWithLocations(query);

		fprintf(file, "%zu %zu\n%s%s", strlen(pstate->p_sourcetext), strlen(tree), pstate->p_sourcetext, tree);
		fclose(file);
		pfree(tree);
	}
	if (next_hook)
		next_hook(pstate, query, jumble);
}

void _PG_init(void)
{
	next_hook = post_parse_analyze_hook;
	post_parse_analyze_hook = write_tree;
}
