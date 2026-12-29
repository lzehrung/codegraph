class Use
{
    public static string Run() => nameof(Fee);
    static int Fee => 7;
    // The valid Fee -> Price rename still changes what Run returns.
}
