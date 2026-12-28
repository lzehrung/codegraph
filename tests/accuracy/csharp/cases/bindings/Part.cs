global using /*def:alias*/Repo = /*use:shop,shopPart*/Shop./*use:models,modelsPart*/Models./*use:repoA,repoB*/Repository;
global using static Helper;

namespace /*def:shopPart*/Shop./*def:modelsPart*/Models
{
    public partial class /*def:repoB*/Repository
    {
        private partial int /*def:combineB*/Combine(int /*def:value*/value) => /*use:value*/value;
        public int Twice() => /*use:twice*/TwiceValue(/*use:seed*/Seed);
        /// <see cref="Choose(string)"/> <!-- cref:text:Choose -->
        public int Invoke(/*use:alias*/Repo other) => other./*use:text*/Choose("x") + other./*use:number*/Choose(1);
    }
}

static class Helper
{
    public static int /*def:twice*/TwiceValue(int value) => 2 * value;
    public static int /*def:ext*/Save(this Shop.Models.Repository repo) => repo.Seed;
}
