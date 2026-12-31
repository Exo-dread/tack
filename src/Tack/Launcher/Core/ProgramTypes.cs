namespace Tack.Launcher.Core;

/// <summary>
/// File types that run code when opened: one list, for everything that asks. A drop onto the orb never
/// keeps a copy of one (Windows' own list, AssocIsDangerous, is asked as well on the PC), and an app's
/// recent files never show one, except <see cref="SourceCode"/>.
/// </summary>
internal static class ProgramTypes
{
    public static readonly IReadOnlySet<string> All = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".exe", ".com", ".scr", ".pif", ".cpl", ".msi", ".msp", ".mst", ".msc", ".msix", ".msixbundle", ".appx", ".appxbundle",
        ".bat", ".cmd", ".ps1", ".psm1", ".psd1", ".ps1xml", ".vb", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".wsc", ".hta",
        ".lnk", ".url", ".website", ".appref-ms", ".application", ".gadget", ".jar", ".reg", ".inf", ".chm", ".scf", ".shb", ".shs",
        ".settingcontent-ms", ".library-ms", ".search-ms", ".searchconnector-ms", ".diagcab", ".xbap", ".xll", ".hlp", ".ins", ".isp",
        ".mshxml", ".py", ".pyw", ".pl", ".rb", ".sys", ".dll", ".ocx", ".drv",
    };

    /// <summary>
    /// Shown among an app's recent files all the same: a recent file only ever opens with the app that listed
    /// it (an editor, say), where these are documents like any other.
    /// </summary>
    public static readonly IReadOnlySet<string> SourceCode = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".py", ".pyw", ".pl", ".rb", ".vb" };
}
