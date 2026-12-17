namespace Starfall.Core.Combat;

public sealed class Weapon
{
    public string Name { get; }
    public int Power { get; }

    public Weapon(string name, int power)
    {
        Name = name;
        Power = power;
    }
}
